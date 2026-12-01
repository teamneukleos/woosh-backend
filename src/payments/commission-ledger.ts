import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

/**
 * Woosh commission revenue, recorded separately from creator money.
 *
 * Each obligation with a non-zero commission has exactly ONE `FEE` LedgerTransaction,
 * idempotency key `fee_<obligationId>`, amount = obligation.platformFee. Its status is the
 * revenue classification and follows the existing payment lifecycle:
 *
 *   PENDING    Commission reserved from the brand wallet at accept, not yet earned.
 *              Stays PENDING while work, the 72h hold, disputes and failed/retried
 *              transfers play out (the brand has not been refunded, the creator not paid).
 *   SUCCEEDED  Earned: the creator payout succeeded (obligation → PAID).
 *   REVERSED   Returned to the brand together with the compensation: a transfer reversed
 *              before payment, or a dispute resolved REFUND_BRAND. Never earned revenue.
 *
 * A transfer Paystack reverses AFTER we recorded it PAID moves no money (the obligation
 * becomes FAILED for manual recovery). The creator was not paid after all, so the
 * commission goes back to PENDING (un-earned); a recovered payout earns it again, and a
 * dispute refund reverses it.
 *
 * Every transition is a conditional update on the row's current status, run inside the
 * same database transaction as the obligation change it belongs to, so retried webhooks,
 * payouts and refunds can never duplicate or double-count revenue. Obligations at 0%
 * (including every obligation created before commission existed) have no FEE row.
 */
export const commissionKey = (obligationId: string) => `fee_${obligationId}`;

type Db = Prisma.TransactionClient | PrismaService;

export async function recordPendingCommission(
  db: Db,
  input: {
    obligationId: string;
    platformFee: number;
    rateBps: number;
    currency: string;
    brandId: string;
    campaignParticipantId: string;
  },
) {
  if (!(input.platformFee > 0)) return null;
  return db.ledgerTransaction.create({
    data: {
      obligationId: input.obligationId,
      type: 'FEE',
      amount: input.platformFee,
      currency: input.currency,
      status: 'PENDING',
      provider: 'woosh_ledger',
      providerReference: commissionKey(input.obligationId),
      idempotencyKey: commissionKey(input.obligationId),
      metadata: {
        brandId: input.brandId,
        campaignParticipantId: input.campaignParticipantId,
        rateBps: input.rateBps,
        purpose: 'platform_commission',
      },
    },
  });
}

/** Creator payout succeeded: the commission is earned. No-op if already earned/reversed. */
export function earnCommission(db: Db, obligationId: string) {
  return db.ledgerTransaction.updateMany({
    where: {
      idempotencyKey: commissionKey(obligationId),
      type: 'FEE',
      status: 'PENDING',
    },
    data: { status: 'SUCCEEDED', completedAt: new Date(), failureReason: null },
  });
}

/** A payout recorded as paid was reversed by the bank: no longer earned, not refunded. */
export function unearnCommission(db: Db, obligationId: string, reason: string) {
  return db.ledgerTransaction.updateMany({
    where: {
      idempotencyKey: commissionKey(obligationId),
      type: 'FEE',
      status: 'SUCCEEDED',
    },
    data: { status: 'PENDING', completedAt: null, failureReason: reason },
  });
}

/**
 * The brand was refunded compensation + commission: the commission is returned.
 * Commission that had already been earned is flagged `reversedAfterEarning` (with when it
 * was earned) so revenue reports can show it as earned and then refunded. Under today's
 * lifecycle every refund happens before the commission is earned, so the flag is a
 * safeguard rather than a normal path.
 */
export async function reverseCommission(
  db: Db,
  obligationId: string,
  reason: string,
) {
  const now = new Date();
  const key = commissionKey(obligationId);
  const fromPending = await db.ledgerTransaction.updateMany({
    where: { idempotencyKey: key, type: 'FEE', status: 'PENDING' },
    data: { status: 'REVERSED', completedAt: now, failureReason: reason },
  });
  if (fromPending.count) return fromPending;
  const earned = await db.ledgerTransaction.findFirst({
    where: { idempotencyKey: key, type: 'FEE', status: 'SUCCEEDED' },
  });
  if (!earned) return fromPending;
  const metadata =
    earned.metadata &&
    typeof earned.metadata === 'object' &&
    !Array.isArray(earned.metadata)
      ? earned.metadata
      : {};
  return db.ledgerTransaction.updateMany({
    where: { id: earned.id, status: 'SUCCEEDED' },
    data: {
      status: 'REVERSED',
      completedAt: now,
      failureReason: reason,
      metadata: {
        ...metadata,
        reversedAfterEarning: true,
        earnedAt: earned.completedAt?.toISOString() ?? null,
      },
    },
  });
}
