import { hashToken } from '../common/crypto/tokens';
import {
  CLAIM_LINK_DAYS,
  deriveClaimToken,
  issueClaimToken,
  recoverClaimToken,
} from './claim-link';

describe('claim links', () => {
  const original = { ...process.env };

  beforeEach(() => {
    process.env.JWT_ACCESS_SECRET = 'test-jwt-secret';
    delete process.env.CLAIM_LINK_SECRET;
  });

  afterAll(() => {
    process.env = original;
  });

  it('issues a 64-hex token, stores only its hash and expires in 14 days', () => {
    const now = new Date('2026-11-28T10:00:00.123Z');
    const issued = issueClaimToken('brand_1', 'prospect_1', now);
    expect(issued.raw).toMatch(/^[0-9a-f]{64}$/);
    expect(issued.hash).toBe(hashToken(issued.raw));
    expect(issued.hash).not.toBe(issued.raw);
    expect(issued.expiresAt.getTime() - now.getTime()).toBe(
      CLAIM_LINK_DAYS * 24 * 60 * 60 * 1000,
    );
  });

  it('rebuilds the raw token from the stored claim', () => {
    const issued = issueClaimToken('brand_1', 'prospect_1');
    const raw = recoverClaimToken({
      brandId: 'brand_1',
      prospectId: 'prospect_1',
      claimToken: issued.hash,
      // As read back from Postgres (millisecond precision).
      claimTokenExpiresAt: new Date(issued.expiresAt.toISOString()),
    });
    expect(raw).toBe(issued.raw);
  });

  it('returns null for older random tokens it cannot rebuild', () => {
    expect(
      recoverClaimToken({
        brandId: 'brand_1',
        prospectId: 'prospect_1',
        claimToken: hashToken('a'.repeat(64)),
        claimTokenExpiresAt: new Date(),
      }),
    ).toBeNull();
  });

  it('is bound to the brand, prospect and expiry', () => {
    const expiresAt = new Date('2026-12-12T10:00:00.000Z');
    const base = deriveClaimToken({ brandId: 'b', prospectId: 'p', expiresAt });
    expect(
      deriveClaimToken({ brandId: 'b2', prospectId: 'p', expiresAt }),
    ).not.toBe(base);
    expect(
      deriveClaimToken({ brandId: 'b', prospectId: 'p2', expiresAt }),
    ).not.toBe(base);
    expect(
      deriveClaimToken({
        brandId: 'b',
        prospectId: 'p',
        expiresAt: new Date(expiresAt.getTime() + 1),
      }),
    ).not.toBe(base);
  });

  it('depends on the server secret and prefers CLAIM_LINK_SECRET', () => {
    const expiresAt = new Date('2026-12-12T10:00:00.000Z');
    const withJwt = deriveClaimToken({
      brandId: 'b',
      prospectId: 'p',
      expiresAt,
    });
    process.env.CLAIM_LINK_SECRET = 'dedicated';
    expect(
      deriveClaimToken({ brandId: 'b', prospectId: 'p', expiresAt }),
    ).not.toBe(withJwt);
  });

  it('refuses to issue links without a secret', () => {
    delete process.env.JWT_ACCESS_SECRET;
    expect(() => issueClaimToken('b', 'p')).toThrow('JWT_ACCESS_SECRET');
  });
});
