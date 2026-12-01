/**
 * Which creator compensation accepting an application commits. The single source of truth
 * for SelectionService.accept and for the brand-facing quote shown before accept.
 *
 *   1. The creator's AGREED offer, if any (the newest one).
 *   2. Otherwise, if an offer is still OPEN or COUNTERED, accept is blocked until it is
 *      agreed (`awaitingAgreement`); `amount` is that latest offer, for display only.
 *   3. Otherwise the application's proposed rate, then the brief's fixed rate.
 */
type Amount = { toString(): string } | number;

export type AcceptCompensation = {
  amount: number | null;
  basis:
    'agreed_offer' | 'pending_offer' | 'proposed_rate' | 'brief_rate' | null;
  awaitingAgreement: boolean;
};

export function acceptCompensation(application: {
  offers: ReadonlyArray<{ status: string; amount: Amount; createdAt: Date }>;
  proposedRate: Amount | null;
  brief: { rateAmount: Amount | null };
}): AcceptCompensation {
  const active = application.offers
    .filter((offer) => ['AGREED', 'OPEN', 'COUNTERED'].includes(offer.status))
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  const agreed = active.find((offer) => offer.status === 'AGREED');
  if (agreed) {
    return {
      amount: Number(agreed.amount),
      basis: 'agreed_offer',
      awaitingAgreement: false,
    };
  }
  if (active.length > 0) {
    return {
      amount: Number(active[0].amount),
      basis: 'pending_offer',
      awaitingAgreement: true,
    };
  }
  if (application.proposedRate != null) {
    return {
      amount: Number(application.proposedRate),
      basis: 'proposed_rate',
      awaitingAgreement: false,
    };
  }
  if (application.brief.rateAmount != null) {
    return {
      amount: Number(application.brief.rateAmount),
      basis: 'brief_rate',
      awaitingAgreement: false,
    };
  }
  return { amount: null, basis: null, awaitingAgreement: false };
}
