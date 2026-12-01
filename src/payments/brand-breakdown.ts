import {
  asNumber,
  obligationBrandTotal,
  priceCommission,
} from '../common/fees';

/**
 * What a brand pays for one creator hire, for brand-facing responses only (never sent to
 * creators). Every figure comes from the backend's single commission calculation:
 *
 *   reserved  read from the PaymentObligation the accept created: its own stored
 *             compensation, commission and snapshotted rate. Equals what was debited.
 *   quote     what accepting now would reserve, priced with the rate in force now
 *             (priceCommission). The obligation snapshots the rate at the moment of
 *             accept, so the reserved figures are always the final word.
 */
export type BrandPaymentBreakdown = {
  basis: 'reserved' | 'quote';
  currency: string;
  creatorCompensation: number;
  commission: number;
  /** Basis points (100 = 1%). */
  commissionRateBps: number;
  total: number;
};

type Money = { toNumber?: () => number } | number;

export function reservedBreakdown(obligation: {
  grossAmount: Money;
  platformFee: Money;
  platformFeeRateBps: number | null;
  currency: string;
}): BrandPaymentBreakdown {
  return {
    basis: 'reserved',
    currency: obligation.currency,
    creatorCompensation: asNumber(obligation.grossAmount) ?? 0,
    commission: asNumber(obligation.platformFee) ?? 0,
    // Obligations from before rates were snapshotted were all created at 0%.
    commissionRateBps: obligation.platformFeeRateBps ?? 0,
    total: obligationBrandTotal(obligation),
  };
}

export function quotedBreakdown(
  compensation: number,
  rateBps: number,
  currency: string,
): BrandPaymentBreakdown {
  const priced = priceCommission(compensation, rateBps);
  return {
    basis: 'quote',
    currency,
    creatorCompensation: priced.gross,
    commission: priced.platformFee,
    commissionRateBps: priced.rateBps,
    total: priced.brandTotal,
  };
}
