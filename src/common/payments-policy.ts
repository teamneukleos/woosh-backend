import type { ObligationStatus } from '@prisma/client';

const TRANSITIONS: Record<ObligationStatus, readonly ObligationStatus[]> = {
  PENDING_FUNDING: ['FUNDED', 'REVERSED'],
  FUNDED: ['COMMITTED', 'APPROVED', 'REVERSED'],
  COMMITTED: ['APPROVED', 'REVERSED', 'DISPUTED'],
  APPROVED: ['PROCESSING', 'DISPUTED', 'REVERSED'],
  PROCESSING: ['PAID', 'FAILED', 'REVERSED'],
  // FAILED: only when Paystack reverses a transfer after it was confirmed paid; the payout
  // then waits for an admin recovery decision or a dispute refund. Nothing moves automatically.
  PAID: ['FAILED'],
  // PAID: Paystack later confirms an attempt we had recorded as failed actually landed.
  FAILED: ['PROCESSING', 'PAID', 'DISPUTED', 'REVERSED'],
  REVERSED: [],
  DISPUTED: ['APPROVED', 'REVERSED'],
};

export function canTransitionObligation(from: ObligationStatus, to: ObligationStatus) {
  return TRANSITIONS[from].includes(to);
}

export function assertObligationTransition(from: ObligationStatus, to: ObligationStatus) {
  if (!canTransitionObligation(from, to)) {
    throw new Error(`Payment cannot move from ${from} to ${to}`);
  }
}

/** 72-hour dispute window after the last deliverable is completed. */
export function payoutReleaseAt(completedAt: Date) {
  return new Date(completedAt.getTime() + 72 * 60 * 60 * 1000);
}

/**
 * TEMPORARY (payout testing): when WOOSH_TEMP_IMMEDIATE_PAYOUT_RELEASE is "true",
 * newly approved earnings are released immediately instead of after the 72-hour hold,
 * creators withdraw them themselves, and the automatic release job is paused.
 * Default OFF. Unset it (or set anything other than "true") to restore the 72-hour
 * policy exactly as before; payoutReleaseAt() itself is unchanged.
 */
export function immediatePayoutReleaseEnabled() {
  return (
    process.env.WOOSH_TEMP_IMMEDIATE_PAYOUT_RELEASE?.trim().toLowerCase() ===
    'true'
  );
}

/** Release time to store when earnings are approved: the 72-hour hold, unless the
 * temporary immediate-release flag is on. Only used for new approvals. */
export function scheduledPayoutReleaseAt(approvedAt: Date) {
  return immediatePayoutReleaseEnabled()
    ? approvedAt
    : payoutReleaseAt(approvedAt);
}

export function disputeWindowOpen(availableAt: Date | null, now = new Date()) {
  return Boolean(availableAt && now < availableAt);
}

export function providerMoneyMatches(input: {
  expectedMajor: number;
  expectedCurrency: string;
  amountMinor?: number;
  currency?: string;
}) {
  return (
    (input.amountMinor == null || input.expectedMajor === input.amountMinor / 100) &&
    (!input.currency || input.expectedCurrency === input.currency)
  );
}

export function assertProductionPaymentConfiguration() {
  if (process.env.NODE_ENV !== 'production') return;
  if (!process.env.PAYSTACK_SECRET_KEY?.trim()) {
    throw new Error('Paystack is required in production');
  }
  if (!process.env.PAYOUT_ACCOUNT_ENCRYPTION_KEY?.trim()) {
    throw new Error('Payout account encryption is required in production');
  }
}

export function canAccessFinancialDocument(input: {
  isPlatformAdmin: boolean;
  actorCreatorProfileId?: string | null;
  actorBrandIds: readonly string[];
  documentCreatorProfileId?: string | null;
  documentBrandId?: string | null;
}) {
  return (
    input.isPlatformAdmin ||
    (!!input.documentCreatorProfileId &&
      input.actorCreatorProfileId === input.documentCreatorProfileId) ||
    (!!input.documentBrandId && input.actorBrandIds.includes(input.documentBrandId))
  );
}
