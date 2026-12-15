/**
 * Instagram Graph business_discovery helpers, shared by the API's creator-media
 * job and the enrichment scripts (scripts/instagram-graph-client.ts re-exports them).
 */
import type { GraphDiscovery } from './instagram-graph-metrics';

export const DISCOVERY_FIELDS =
  'business_discovery.username({handle}){id,username,name,biography,followers_count,media_count,profile_picture_url,website,media.limit(25){id,caption,like_count,comments_count,view_count,play_count,media_type,media_product_type,timestamp,permalink,media_url,thumbnail_url}}';

export function normalizeHandle(handle: string) {
  return handle.trim().replace(/^@/, '').toLowerCase();
}

export function isRateLimited(
  status: number,
  body: { error?: { code?: number; message?: string } },
) {
  const code = body.error?.code;
  const message = (body.error?.message ?? '').toLowerCase();
  return (
    status === 429 ||
    code === 4 ||
    code === 17 ||
    code === 32 ||
    code === 613 ||
    message.includes('rate limit') ||
    message.includes('too many calls') ||
    message.includes('request limit')
  );
}

export function isExpiredToken(body: {
  error?: { code?: number; message?: string };
}) {
  const code = body.error?.code;
  const message = (body.error?.message ?? '').toLowerCase();
  return (
    code === 190 ||
    code === 102 ||
    message.includes('expired') ||
    message.includes('session has expired') ||
    message.includes('invalid oauth')
  );
}

export function graphUrl(
  igUserId: string,
  handle: string,
  token: string,
  version: string,
) {
  const params = new URLSearchParams({
    fields: DISCOVERY_FIELDS.replace('{handle}', handle),
    access_token: token,
  });
  return `https://graph.facebook.com/${version}/${igUserId}?${params.toString()}`;
}

export async function fetchDiscovery(input: {
  igUserId: string;
  handle: string;
  token: string;
  version: string;
}) {
  const res = await fetch(
    graphUrl(input.igUserId, input.handle, input.token, input.version),
  );
  const body = (await res.json()) as {
    business_discovery?: GraphDiscovery;
    error?: {
      code?: number;
      error_subcode?: number;
      message?: string;
      type?: string;
    };
  };
  return { status: res.status, body };
}
