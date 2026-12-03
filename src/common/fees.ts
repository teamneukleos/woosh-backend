import { BadRequestException, ForbiddenException } from '@nestjs/common';

/**
 * Woosh's platform commission.
 *
 * The commission is charged to the BRAND on top of the creator's agreed compensation:
 *   creator compensation (grossAmount) = what the creator is paid, in full (netAmount)
 *   Woosh commission     (platformFee) = compensation × rate
 *   brand pays                         = compensation + commission
 * The creator's payout never includes or loses any of the commission.
 *
 * Rates are basis points (100 bps = 1%, 10,000 bps = 100%), so they are exact integers.
 * The rate itself is configured by a platform admin (CommissionSetting) and snapshotted on
 * each PaymentObligation; there is deliberately no default rate in code.
 * Paystack processing fees are separate.
 */
export const MAX_COMMISSION_BPS = 10_000;

export function isValidCommissionBps(rateBps: number) {
  return (
    Number.isInteger(rateBps) && rateBps >= 0 && rateBps <= MAX_COMMISSION_BPS
  );
}

/**
 * A percentage with at most two decimal places (e.g. 12.5) as basis points (1250).
 * Returns null for anything that is not a valid rate between 0% and 100%.
 */
export function percentToCommissionBps(percent: unknown) {
  if (typeof percent !== 'number' || !Number.isFinite(percent)) return null;
  const bps = Math.round(percent * 100);
  if (Math.abs(bps - percent * 100) > 1e-6) return null; // more than two decimal places
  return isValidCommissionBps(bps) ? bps : null;
}

export function commissionBpsToPercent(rateBps: number) {
  return rateBps / 100;
}

const toKobo = (amount: number) => Math.round(amount * 100);
const fromKobo = (kobo: number) => kobo / 100;

/**
 * Prices one creator hire. Works in kobo so amounts are exact to the kobo; the commission
 * is rounded half-up to the nearest kobo.
 */
export function priceCommission(gross: number, rateBps: number) {
  if (!Number.isFinite(gross) || gross < 0) {
    throw new Error('Creator compensation must be a non-negative amount.');
  }
  if (!isValidCommissionBps(rateBps)) {
    throw new Error(`Invalid commission rate: ${rateBps} bps.`);
  }
  const grossKobo = toKobo(gross);
  const feeKobo = Math.round((grossKobo * rateBps) / MAX_COMMISSION_BPS);
  return {
    rateBps,
    gross: fromKobo(grossKobo),
    platformFee: fromKobo(feeKobo),
    /** The creator always receives the full compensation. */
    net: fromKobo(grossKobo),
    /** What the brand wallet is debited. */
    brandTotal: fromKobo(grossKobo + feeKobo),
  };
}

/**
 * Refusal for a member who cannot approve money (a manager) accepting a hire whose total
 * brand commitment is above the manager threshold. Compares the brand total, not just the
 * creator's compensation.
 */
export function approvalLimitExceeded(
  priced: ReturnType<typeof priceCommission>,
  limit: number,
) {
  const breakdown =
    priced.platformFee > 0
      ? ` (₦${priced.gross.toLocaleString()} creator compensation + ₦${priced.platformFee.toLocaleString()} Woosh platform fee)`
      : '';
  return new ForbiddenException(
    `Total ₦${priced.brandTotal.toLocaleString()}${breakdown} exceeds manager threshold ₦${limit.toLocaleString()}. An owner or finance user must accept.`,
  );
}

/** ₦100,000 / ₦358.33 (Nigerian grouping; kobo only when there are any). */
export function formatMoney(amount: number, currency = 'NGN') {
  const value = amount.toLocaleString('en-NG', {
    minimumFractionDigits: Number.isInteger(amount) ? 0 : 2,
    maximumFractionDigits: 2,
  });
  return currency === 'NGN' ? `₦${value}` : `${currency} ${value}`;
}

export const INSUFFICIENT_FUNDS = 'INSUFFICIENT_FUNDS';

/**
 * The wallet cannot cover the full commitment (compensation + platform fee). Everything
 * comes from the pricing that would have been reserved, so it follows the configured rate
 * and the platform fee rounding; the shortfall is exact to the kobo.
 */
export function insufficientFunds(
  priced: ReturnType<typeof priceCommission>,
  availableBalance: number,
  currency: string,
) {
  const shortfall = fromKobo(
    Math.max(0, toKobo(priced.brandTotal) - toKobo(availableBalance)),
  );
  const rate = `${(priced.rateBps / 100).toLocaleString('en-NG', { maximumFractionDigits: 2 })}%`;
  return new BadRequestException({
    statusCode: 400,
    error: 'Bad Request',
    code: INSUFFICIENT_FUNDS,
    message:
      `Your available balance is ${formatMoney(availableBalance, currency)}, but accepting this creator requires ` +
      `${formatMoney(priced.brandTotal, currency)}, including the Woosh platform fee of ` +
      `${formatMoney(priced.platformFee, currency)} (${rate}). ` +
      `Please add ${formatMoney(shortfall, currency)} to your wallet to continue.`,
    details: {
      currency,
      availableBalance: fromKobo(toKobo(availableBalance)),
      creatorCompensation: priced.gross,
      platformFee: priced.platformFee,
      platformFeeRateBps: priced.rateBps,
      totalRequired: priced.brandTotal,
      shortfall,
    },
  });
}

type Money = { toNumber?: () => number } | number;

/**
 * What accepting this obligation took out of the brand wallet, from its own stored
 * amounts. Never recomputed from the current rate, so rate changes cannot affect it.
 */
export function obligationBrandTotal(obligation: {
  grossAmount: Money;
  platformFee: Money;
}) {
  return fromKobo(
    toKobo(asNumber(obligation.grossAmount) ?? 0) +
      toKobo(asNumber(obligation.platformFee) ?? 0),
  );
}

export function asNumber(
  value: { toNumber?: () => number } | number | null | undefined,
) {
  if (value == null) return null;
  if (typeof value === 'number') return value;
  return typeof value.toNumber === 'function'
    ? value.toNumber()
    : Number(value);
}
