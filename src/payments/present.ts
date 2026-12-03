import { asNumber } from '../common/fees';
import { immediatePayoutReleaseEnabled } from '../common/payments-policy';
import { reservedBreakdown } from './brand-breakdown';

export function presentPayoutAccount(account: {
  id: string;
  bankCode: string;
  bankName: string | null;
  accountName: string | null;
  accountNumberLast4: string | null;
  currency: string;
  verifiedAt: Date | null;
} | null) {
  if (!account) return null;
  return {
    id: account.id,
    bankCode: account.bankCode,
    bankName: account.bankName,
    accountName: account.accountName,
    accountNumberLast4: account.accountNumberLast4,
    currency: account.currency,
    verifiedAt: account.verifiedAt,
  };
}

export function presentMoney(value: { toNumber?: () => number } | number | null | undefined) {
  return asNumber(value) ?? 0;
}

/**
 * Where a creator payment sits on the Earnings page. Every payment has exactly one stage.
 *  reserved   — funds held at accept; work not (fully) approved, so not earned yet
 *  pending    — final work approved, inside the 72-hour hold
 *  ready      — TEMPORARY (WOOSH_TEMP_IMMEDIATE_PAYOUT_RELEASE): released, and no transfer
 *               started yet; the creator withdraws it. Only used while the flag is on.
 *  processing — hold over, waiting for or inside the Paystack transfer
 *  paid       — Paystack confirmed the transfer
 *  attention  — failed, disputed or reversed: never shown as paid
 */
export type EarningsStage =
  'reserved' | 'pending' | 'ready' | 'processing' | 'paid' | 'attention';

export function earningsStage(
  obligation: { status: string; availableAt: Date | null },
  now = new Date(),
): EarningsStage {
  switch (obligation.status) {
    case 'PAID':
      return 'paid';
    case 'PROCESSING':
      return 'processing';
    case 'APPROVED':
      if (!obligation.availableAt) return 'reserved';
      if (obligation.availableAt > now) return 'pending';
      // With the flag off the release job picks it up, so it shows as processing (as
      // before). With it on, nothing moves until the creator withdraws.
      return immediatePayoutReleaseEnabled() ? 'ready' : 'processing';
    case 'FAILED':
    case 'DISPUTED':
    case 'REVERSED':
      return 'attention';
    default:
      return 'reserved';
  }
}

export function presentObligation(obligation: {
  id: string;
  status: string;
  grossAmount: { toNumber?: () => number } | number;
  platformFee: { toNumber?: () => number } | number;
  platformFeeRateBps: number | null;
  netAmount: { toNumber?: () => number } | number;
  currency: string;
  approvedAt: Date | null;
  availableAt: Date | null;
  processingAt: Date | null;
  paidAt: Date | null;
  failedAt: Date | null;
  reversedAt: Date | null;
  failureReason: string | null;
  reversalReason: string | null;
  createdAt: Date;
  participant?: {
    creatorProfileId: string;
    campaign: {
      id: string;
      title: string;
      brand: { id: string; name: string };
    };
    creator?: { displayName: string };
    deliverables?: Array<{ id: string; title: string; state: string }>;
  };
  disputes?: Array<{
    id: string;
    status: string;
    category: string;
    subject: string;
    createdAt: Date;
  }>;
  transactions?: Array<{
    id: string;
    type: string;
    status: string;
    amount: { toNumber?: () => number } | number;
    currency: string;
    createdAt: Date;
    completedAt: Date | null;
  }>;
}) {
  return {
    id: obligation.id,
    status: obligation.status,
    stage: earningsStage(obligation),
    /** When the 72-hour hold ends (null until the final deliverable is approved). */
    releaseAt: obligation.availableAt,
    deliverables: (obligation.participant?.deliverables ?? []).map((row) => ({
      id: row.id,
      title: row.title,
      state: row.state,
    })),
    grossAmount: presentMoney(obligation.grossAmount),
    platformFee: presentMoney(obligation.platformFee),
    netAmount: presentMoney(obligation.netAmount),
    currency: obligation.currency,
    /** Brand-facing: compensation + Woosh commission (snapshotted rate) = total reserved. */
    brandBreakdown: reservedBreakdown(obligation),
    approvedAt: obligation.approvedAt,
    availableAt: obligation.availableAt,
    processingAt: obligation.processingAt,
    paidAt: obligation.paidAt,
    failedAt: obligation.failedAt,
    reversedAt: obligation.reversedAt,
    failureReason: obligation.failureReason,
    reversalReason: obligation.reversalReason,
    createdAt: obligation.createdAt,
    campaign: obligation.participant
      ? {
          id: obligation.participant.campaign.id,
          title: obligation.participant.campaign.title,
          brand: obligation.participant.campaign.brand,
        }
      : undefined,
    creator: obligation.participant?.creator
      ? { displayName: obligation.participant.creator.displayName }
      : undefined,
    disputes: obligation.disputes?.map((row) => ({
      id: row.id,
      status: row.status,
      category: row.category,
      subject: row.subject,
      createdAt: row.createdAt,
    })),
    // Commission (FEE) rows are Woosh's internal revenue records: the brand already sees the
    // commission in brandBreakdown and in the reservation, so listing them would read as a
    // second charge. Woosh revenue is reported through the admin revenue endpoint.
    transactions: obligation.transactions
      ?.filter((row) => row.type !== 'FEE')
      .map((row) => ({
        id: row.id,
        type: row.type,
        status: row.status,
        amount: presentMoney(row.amount),
        currency: row.currency,
        createdAt: row.createdAt,
        completedAt: row.completedAt,
      })),
  };
}

/**
 * What a creator may see of a payment: their full compensation and their payout attempts.
 * Never Woosh's commission (platformFee), and no reservation/refund/commission ledger rows,
 * whose amounts include the commission charged to the brand.
 */
export function presentObligationForCreator(
  obligation: Parameters<typeof presentObligation>[0],
  /** TEMPORARY: whether the creator may withdraw this payment now (computed by the
   * payout service with the same checks it enforces). Always false with the flag off. */
  canWithdraw = false,
) {
  const view = presentObligation({
    ...obligation,
    transactions: obligation.transactions?.filter(
      (row) => row.type === 'PAYOUT',
    ),
  });
  const { platformFee, brandBreakdown, ...creatorView } = view;
  void platformFee;
  void brandBreakdown;
  return { ...creatorView, canWithdraw };
}
