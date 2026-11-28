import { createHmac, timingSafeEqual } from 'crypto';
import { hashToken } from '../common/crypto/tokens';

/**
 * Claim links for brief invitations to unclaimed prospects.
 *
 * The raw token is derived with an HMAC over the brand, prospect and expiry, keyed by a
 * server secret. The database still stores only sha256(raw) in BrandInterest.claimToken,
 * so claim lookups are unchanged. Platform admins can rebuild the same link later for
 * manual outreach without the raw token ever being stored or logged.
 *
 * Links issued before this existed used random tokens. Those cannot be rebuilt;
 * recoverClaimToken returns null for them.
 */

export const CLAIM_LINK_DAYS = 14;

function claimLinkSecret() {
  const secret =
    process.env.CLAIM_LINK_SECRET?.trim() ||
    process.env.JWT_ACCESS_SECRET?.trim();
  if (!secret) {
    throw new Error(
      'CLAIM_LINK_SECRET or JWT_ACCESS_SECRET is required for claim links',
    );
  }
  return secret;
}

export function deriveClaimToken(input: {
  brandId: string;
  prospectId: string;
  expiresAt: Date;
}) {
  return createHmac('sha256', claimLinkSecret())
    .update(
      `woosh:claim-link:v1:${input.brandId}:${input.prospectId}:${input.expiresAt.getTime()}`,
    )
    .digest('hex');
}

/** New claim token for one brand and prospect, valid for CLAIM_LINK_DAYS. */
export function issueClaimToken(
  brandId: string,
  prospectId: string,
  now = new Date(),
) {
  // Whole milliseconds, which is what Postgres keeps, so the token can be rebuilt.
  const expiresAt = new Date(now.getTime());
  expiresAt.setDate(expiresAt.getDate() + CLAIM_LINK_DAYS);
  const raw = deriveClaimToken({ brandId, prospectId, expiresAt });
  return { raw, hash: hashToken(raw), expiresAt };
}

/** The raw token behind a stored claim, or null for links that cannot be rebuilt. */
export function recoverClaimToken(interest: {
  brandId: string;
  prospectId: string | null;
  claimToken: string;
  claimTokenExpiresAt: Date;
}) {
  if (!interest.prospectId) return null;
  const raw = deriveClaimToken({
    brandId: interest.brandId,
    prospectId: interest.prospectId,
    expiresAt: interest.claimTokenExpiresAt,
  });
  const expected = Buffer.from(interest.claimToken, 'utf8');
  const actual = Buffer.from(hashToken(raw), 'utf8');
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    return null;
  }
  return raw;
}
