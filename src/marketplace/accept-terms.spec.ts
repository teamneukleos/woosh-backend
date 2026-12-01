import { acceptCompensation } from './accept-terms';

const at = (minutes: number) => new Date(Date.UTC(2026, 0, 1, 0, minutes));

describe('acceptCompensation', () => {
  it('uses the newest AGREED offer, even if a newer offer is open', () => {
    expect(
      acceptCompensation({
        offers: [
          { status: 'AGREED', amount: 90_000, createdAt: at(1) },
          { status: 'AGREED', amount: 95_000, createdAt: at(2) },
          { status: 'OPEN', amount: 120_000, createdAt: at(3) },
          { status: 'SUPERSEDED', amount: 200_000, createdAt: at(4) },
        ],
        proposedRate: 80_000,
        brief: { rateAmount: 70_000 },
      }),
    ).toEqual({
      amount: 95_000,
      basis: 'agreed_offer',
      awaitingAgreement: false,
    });
  });

  it('blocks accept while an offer awaits agreement, showing that offer', () => {
    expect(
      acceptCompensation({
        offers: [
          { status: 'OPEN', amount: 100_000, createdAt: at(1) },
          { status: 'COUNTERED', amount: 110_000, createdAt: at(2) },
        ],
        proposedRate: 80_000,
        brief: { rateAmount: 70_000 },
      }),
    ).toEqual({
      amount: 110_000,
      basis: 'pending_offer',
      awaitingAgreement: true,
    });
  });

  it('ignores expired, withdrawn and superseded offers', () => {
    expect(
      acceptCompensation({
        offers: [
          { status: 'EXPIRED', amount: 1, createdAt: at(1) },
          { status: 'WITHDRAWN', amount: 2, createdAt: at(2) },
        ],
        proposedRate: { toString: () => '80000.50' },
        brief: { rateAmount: 70_000 },
      }),
    ).toEqual({
      amount: 80_000.5,
      basis: 'proposed_rate',
      awaitingAgreement: false,
    });
  });

  it('falls back to the brief rate, then to nothing', () => {
    expect(
      acceptCompensation({
        offers: [],
        proposedRate: null,
        brief: { rateAmount: 70_000 },
      }),
    ).toEqual({
      amount: 70_000,
      basis: 'brief_rate',
      awaitingAgreement: false,
    });
    expect(
      acceptCompensation({
        offers: [],
        proposedRate: null,
        brief: { rateAmount: null },
      }),
    ).toEqual({ amount: null, basis: null, awaitingAgreement: false });
  });
});
