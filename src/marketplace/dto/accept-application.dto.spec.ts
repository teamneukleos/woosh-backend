import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { AcceptApplicationDto } from './accept-application.dto';

const valid = (body: unknown) =>
  validateSync(plainToInstance(AcceptApplicationDto, body), {
    whitelist: true,
    forbidNonWhitelisted: true,
  }).length === 0;

describe('AcceptApplicationDto', () => {
  it('accepts an empty body and confirmed amounts', () => {
    expect(valid({})).toBe(true);
    expect(
      valid({ expectedTotal: 110_000, expectedCommissionRateBps: 1_000 }),
    ).toBe(true);
    expect(valid({ expectedTotal: 358.33, expectedCommissionRateBps: 0 })).toBe(
      true,
    );
  });

  it.each([
    { expectedTotal: -1 },
    { expectedTotal: 1.234 },
    { expectedTotal: '110000' },
    { expectedCommissionRateBps: 12.5 },
    { expectedCommissionRateBps: 10_001 },
    { amount: 5 },
  ])('rejects %p', (body) => {
    expect(valid(body)).toBe(false);
  });
});
