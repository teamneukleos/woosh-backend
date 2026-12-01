import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { CommissionRevenueQueryDto } from './commission-revenue-query.dto';
import { UpdateCommissionRateDto } from './update-commission-rate.dto';

// Mirrors the global ValidationPipe (whitelist, forbidNonWhitelisted, transform).
function check<T extends object>(cls: new () => T, body: unknown) {
  const instance = plainToInstance(cls, body);
  const errors = validateSync(instance, {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  return { instance, ok: errors.length === 0 };
}

describe('UpdateCommissionRateDto', () => {
  it.each([0, 0.01, 12.5, 15, 100])('accepts %p', (ratePercent) => {
    expect(check(UpdateCommissionRateDto, { ratePercent }).ok).toBe(true);
  });

  it.each([[-1], [100.01], [12.345], ['15'], [null], [Number.NaN], [Infinity]])(
    'rejects %p',
    (ratePercent) => {
      expect(check(UpdateCommissionRateDto, { ratePercent }).ok).toBe(false);
    },
  );

  it('rejects missing or extra fields', () => {
    expect(check(UpdateCommissionRateDto, {}).ok).toBe(false);
    expect(
      check(UpdateCommissionRateDto, { ratePercent: 5, scope: 'brand' }).ok,
    ).toBe(false);
  });
});

describe('CommissionRevenueQueryDto', () => {
  it('accepts an empty query and full filters, converting page to a number', () => {
    expect(check(CommissionRevenueQueryDto, {}).ok).toBe(true);
    const { instance, ok } = check(CommissionRevenueQueryDto, {
      from: '2026-01-01',
      to: '2026-01-31',
      status: 'SUCCEEDED',
      page: '2',
    });
    expect(ok).toBe(true);
    expect(instance.page).toBe(2);
  });

  it.each([
    { from: '01/01/2026' },
    { to: '2026-1-5' },
    { status: 'PAID' },
    { page: '0' },
    { page: 'two' },
    { brandId: 'x' },
  ])('rejects %p', (query) => {
    expect(check(CommissionRevenueQueryDto, query).ok).toBe(false);
  });
});
