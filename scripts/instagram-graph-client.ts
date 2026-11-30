/**
 * Instagram Graph (business_discovery) helpers shared by the enrichment script and the
 * token-failure retry. Moved unchanged from enrich-instagram-graph.ts.
 */
import { uploadToCloudinary } from '../src/storage/cloudinary';
import {
  metricsFromDiscovery,
  type GraphDiscovery,
} from './instagram-graph-metrics';

export const DISCOVERY_FIELDS =
  'business_discovery.username({handle}){id,username,name,biography,followers_count,media_count,profile_picture_url,website,media.limit(25){id,caption,like_count,comments_count,view_count,play_count,media_type,media_product_type,timestamp,permalink,media_url,thumbnail_url}}';

export function normalizeHandle(handle: string) {
  return handle.trim().replace(/^@/, '').toLowerCase();
}

export async function uploadInstagramAvatar(
  imageUrl: string | undefined,
  handle: string,
) {
  if (!imageUrl) return undefined;

  const cloudName = process.env.CLOUDINARY_CLOUD_NAME?.trim();
  const apiKey = process.env.CLOUDINARY_API_KEY?.trim();
  const apiSecret = process.env.CLOUDINARY_API_SECRET?.trim();
  const root =
    process.env.CLOUDINARY_FOLDER?.trim().replace(/\/$/, '') || 'woosh';

  if (!cloudName || !apiKey || !apiSecret) {
    throw new Error(
      'Cloudinary credentials are required to store creator avatars.',
    );
  }

  const response = await fetch(imageUrl);

  if (!response.ok) {
    throw new Error(
      `Instagram avatar download failed for @${handle}: ${response.status}`,
    );
  }

  const contentType = response.headers
    .get('content-type')
    ?.split(';')[0]
    .trim();

  if (!contentType?.startsWith('image/')) {
    throw new Error(
      `Instagram returned an invalid avatar image for @${handle}.`,
    );
  }

  const buffer = Buffer.from(await response.arrayBuffer());

  if (!buffer.length) {
    throw new Error(`Instagram returned an empty avatar for @${handle}.`);
  }

  const uploaded = await uploadToCloudinary({
    cloudName,
    apiKey,
    apiSecret,
    buffer,
    filename: `${handle}.jpg`,
    contentType,
    folder: `${root}/creators/prospects/instagram`,
    publicId: handle,
  });

  return uploaded.url;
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
    error?: { code?: number; message?: string; type?: string };
  };
  return { status: res.status, body };
}

/**
 * The prospect fields written for a successful business_discovery response (the same
 * mapping the enrichment script has always used).
 */
export async function discoveryToProspectRecord(
  discovery: GraphDiscovery,
  handle: string,
  locationCountry: string | undefined,
  uploadAvatar: typeof uploadInstagramAvatar = uploadInstagramAvatar,
) {
  const metrics = metricsFromDiscovery(discovery);
  return {
    displayName: discovery.name || discovery.username || handle,
    locationCountry,
    followerEstimate: discovery.followers_count ?? undefined,
    avatarUrl: await uploadAvatar(discovery.profile_picture_url, handle),
    biography: discovery.biography ?? undefined,
    website: discovery.website ?? undefined,
    mediaCount: discovery.media_count ?? undefined,
    engagementRate: metrics.engagementRate ?? undefined,
    averageLikes: metrics.averageLikes ?? undefined,
    averageComments: metrics.averageComments ?? undefined,
    averageViews: metrics.averageViews ?? undefined,
    metricSampleSize: metrics.sampleSize,
    graphStatus: 'ok' as const,
    graphFetchedAt: new Date(),
    graphPayload: discovery,
  };
}
