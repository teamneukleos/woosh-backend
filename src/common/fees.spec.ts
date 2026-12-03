import {
  formatMoney,
  insufficientFunds,
  obligationBrandTotal,
  percentToCommissionBps,
  priceCommission,
} from './fees';

describe('priceCommission', () => {
  it('at 0% the brand pays exactly the creator compensation', () => {
    expect(priceCommission(150_000, 0)).toEqual({
      rateBps: 0,
      gross: 150_000,
      platformFee: 0,
      net: 150_000,
      brandTotal: 150_000,
    });
  });

  it('adds the commission on top for the brand and never deducts it from the creator', () => {
    // Illustrative rate only; the real rate is configured by an admin.
    expect(priceCommission(500_000, 1_500)).toEqual({
      rateBps: 1_500,
      gross: 500_000,
      platformFee: 75_000,
      net: 500_000,
      brandTotal: 575_000,
    });
  });

  it('supports any configured rate, not just one hard-coded value', () => {
    expect(priceCommission(200_000, 1_250)).toMatchObject({
      platformFee: 25_000,
      net: 200_000,
      brandTotal: 225_000,
    });
    expect(priceCommission(200_000, 10_000)).toMatchObject({
      platformFee: 200_000,
      brandTotal: 400_000,
    });
  });

  it('is exact to the kobo and rounds the commission half-up', () => {
    // 333.33 × 7.5% = 24.99975 → 25.00
    expect(priceCommission(333.33, 750)).toMatchObject({
      gross: 333.33,
      platformFee: 25,
      net: 333.33,
      brandTotal: 358.33,
    });
    // 0.1 + 0.2 style float drift never leaks into the totals
    expect(priceCommission(0.3, 1_000).brandTotal).toBe(0.33);
  });

  it('rejects invalid rates and amounts', () => {
    expect(() => priceCommission(1_000, -1)).toThrow();
    expect(() => priceCommission(1_000, 10_001)).toThrow();
    expect(() => priceCommission(1_000, 12.5)).toThrow();
    expect(() => priceCommission(-1, 0)).toThrow();
    expect(() => priceCommission(Number.NaN, 0)).toThrow();
  });
});

describe('percentToCommissionBps', () => {
  it('converts percentages with up to two decimals', () => {
    expect(percentToCommissionBps(0)).toBe(0);
    expect(percentToCommissionBps(15)).toBe(1_500);
    expect(percentToCommissionBps(12.5)).toBe(1_250);
    expect(percentToCommissionBps(0.01)).toBe(1);
    expect(percentToCommissionBps(100)).toBe(10_000);
  });

  it('rejects anything that is not a valid 0–100% rate', () => {
    for (const value of [
      -0.01,
      100.01,
      12.345,
      Number.NaN,
      Infinity,
      '15',
      null,
      undefined,
    ]) {
      expect(percentToCommissionBps(value)).toBeNull();
    }
  });
});

describe('obligationBrandTotal', () => {
  it('uses the amounts stored on the obligation', () => {
    expect(
      obligationBrandTotal({ grossAmount: 500_000, platformFee: 75_000 }),
    ).toBe(575_000);
    expect(obligationBrandTotal({ grossAmount: 500_000, platformFee: 0 })).toBe(
      500_000,
    );
    expect(
      obligationBrandTotal({
        grossAmount: { toNumber: () => 0.1 },
        platformFee: { toNumber: () => 0.2 },
      }),
    ).toBe(0.3);
  });
});

describe('insufficientFunds', () => {
  it('formats naira with Nigerian grouping and kobo only when present', () => {
    expect(formatMoney(112_000)).toBe('₦112,000');
    expect(formatMoney(358.33)).toBe('₦358.33');
    expect(formatMoney(5, 'USD')).toBe('USD 5');
  });

  it('never reports a negative shortfall', () => {
    const body = insufficientFunds(
      priceCommission(100_000, 1_200),
      200_000,
      'NGN',
    ).getResponse() as {
      details: { shortfall: number };
    };
    expect(body.details.shortfall).toBe(0);
  });
});
