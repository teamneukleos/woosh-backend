import { createHash } from 'crypto';
import { Injectable, Logger } from '@nestjs/common';
import {
  DeleteObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { ProspectStatus, SocialChannel } from '@prisma/client';
import {
  fetchDiscovery,
  isExpiredToken,
  isRateLimited,
} from '../creator/instagram-graph';
import {
  metricsFromDiscovery,
  type GraphDiscovery,
} from '../creator/instagram-graph-metrics';
import { PrismaService } from '../prisma/prisma.service';

const DAY_MS = 86_400_000;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
/** Posts shown on a creator profile (recentPostsFromPayload). */
export const HOSTED_POSTS = 3;
/** Our S3 copy of a post's preview image, stored on the post in graphPayload. */
export const HOSTED_IMAGE_FIELD = 'woosh_image_url';

export type CreatorMediaResult = {
  status: 'not_configured' | 'done' | 'rate_limited' | 'time_budget';
  due: number;
  refreshed: number;
  /** Every creator Instagram gave no profile for (not found + retry soon). */
  graphErrors: number;
  /** Of those, accounts Instagram says no longer exist as business/creator accounts. */
  notFound: number;
  /** Graph error counts by "code/subcode" (or "no_profile"), to see what failed. */
  graphErrorCodes: Record<string, number>;
  imageErrors: number;
  imagesUploaded: number;
};

export class GraphTokenExpiredError extends Error {}

/**
 * Instagram's answer means the account itself can't be read: "Cannot find
 * User" (110, subcode 2207013), or a reply with no profile and no error.
 * Other errors may be temporary and are retried sooner.
 */
export function isAccountGone(body: {
  error?: { code?: number; error_subcode?: number; message?: string };
}) {
  const error = body.error;
  if (!error) return true;
  return (
    error.code === 110 ||
    error.error_subcode === 2207013 ||
    /cannot find user|cannot be found/i.test(error.message ?? '')
  );
}

type Config = NonNullable<ReturnType<CreatorMediaService['config']>>;
type DueProspect = {
  id: string;
  handle: string;
  avatarUrl: string | null;
  graphPayload: unknown;
};

/**
 * Keeps creator avatars and the three post previews on our own storage
 * (S3 + CloudFront at MEDIA_BASE_URL). Instagram's CDN links expire after
 * about a week, so each run refreshes the creators whose data is oldest,
 * re-reading business_discovery (metrics + fresh links) and copying the
 * images. Run hourly; each creator comes round about once a week, and the
 * first pass backfills everyone.
 */
@Injectable()
export class CreatorMediaService {
  private readonly logger = new Logger(CreatorMediaService.name);
  private s3?: S3Client;

  constructor(private readonly prisma: PrismaService) {}

  private config() {
    const bucket = process.env.MEDIA_BUCKET?.trim();
    const baseUrl = process.env.MEDIA_BASE_URL?.trim().replace(/\/$/, '');
    const igUserId = process.env.META_IG_USER_ID?.trim();
    const token = process.env.META_IG_ACCESS_TOKEN?.trim();
    if (!bucket || !baseUrl || !igUserId || !token) return null;
    return {
      bucket,
      baseUrl,
      igUserId,
      token,
      version: process.env.META_GRAPH_VERSION?.trim() || 'v26.0',
      batch: Number(process.env.CREATOR_MEDIA_BATCH ?? '150'),
      refreshDays: Number(process.env.CREATOR_MEDIA_REFRESH_DAYS ?? '7'),
      budgetMs: Number(process.env.CREATOR_MEDIA_BUDGET_MS ?? 90_000),
      concurrency: Number(process.env.CREATOR_MEDIA_CONCURRENCY ?? '3'),
    };
  }

  async run(now = new Date()): Promise<CreatorMediaResult> {
    const result: CreatorMediaResult = {
      status: 'done',
      due: 0,
      refreshed: 0,
      graphErrors: 0,
      notFound: 0,
      graphErrorCodes: {},
      imageErrors: 0,
      imagesUploaded: 0,
    };
    const cfg = this.config();
    if (!cfg) {
      this.logger.warn(
        'creator-media: MEDIA_BUCKET, MEDIA_BASE_URL, META_IG_USER_ID or META_IG_ACCESS_TOKEN is not set; skipping.',
      );
      return { ...result, status: 'not_configured' };
    }
    this.s3 ??= new S3Client({});
    const started = Date.now();
    const cutoff = new Date(now.getTime() - cfg.refreshDays * DAY_MS);

    const due = await this.prisma.creatorProspect.findMany({
      where: {
        channel: SocialChannel.INSTAGRAM,
        status: { not: ProspectStatus.CLAIMED },
        graphStatus: 'ok',
        OR: [{ graphFetchedAt: null }, { graphFetchedAt: { lt: cutoff } }],
      },
      orderBy: [{ graphFetchedAt: { sort: 'asc', nulls: 'first' } }],
      take: cfg.batch,
      select: { id: true, handle: true, avatarUrl: true, graphPayload: true },
    });
    result.due = due.length;

    // A few creators at a time, and stop starting new ones after the budget,
    // so the request answers before the load balancer's 120 s idle timeout.
    let next = 0;
    let stop = false;
    let fatal: Error | undefined;
    const worker = async () => {
      while (!stop) {
        if (Date.now() - started > cfg.budgetMs) {
          if (result.status === 'done') result.status = 'time_budget';
          stop = true;
          break;
        }
        const prospect = due[next++];
        if (!prospect) break;
        try {
          if (
            (await this.refreshOne(cfg, prospect, now, result)) ===
            'rate_limited'
          ) {
            result.status = 'rate_limited';
            stop = true;
          }
        } catch (error) {
          fatal ??= error instanceof Error ? error : new Error(String(error));
          stop = true;
        }
      }
    };
    await Promise.all(Array.from({ length: cfg.concurrency }, worker));
    if (fatal) throw fatal;

    this.logger.log(`creator-media ${JSON.stringify(result)}`);
    return result;
  }

  private async refreshOne(
    cfg: Config,
    prospect: DueProspect,
    now: Date,
    result: CreatorMediaResult,
  ): Promise<'ok' | 'rate_limited'> {
    const { status, body } = await fetchDiscovery({
      igUserId: cfg.igUserId,
      handle: prospect.handle,
      token: cfg.token,
      version: cfg.version,
    });
    if (isExpiredToken(body)) {
      throw new GraphTokenExpiredError(
        `creator-media: Instagram token rejected (${body.error?.message ?? 'expired'}). Renew META_IG_ACCESS_TOKEN in woosh-production/instagram-graph.`,
      );
    }
    if (isRateLimited(status, body)) return 'rate_limited';

    const discovery = body.business_discovery;
    if (!discovery?.username) {
      const error = body.error;
      const key = error
        ? `${error.code ?? '?'}/${error.error_subcode ?? '-'}`
        : 'no_profile';
      result.graphErrors += 1;
      result.graphErrorCodes[key] = (result.graphErrorCodes[key] ?? 0) + 1;
      this.logger.warn(
        `creator-media: no profile for @${prospect.handle} (${key}${error?.message ? `: ${error.message.slice(0, 160)}` : ''})`,
      );

      if (isAccountGone(body)) {
        // Renamed, switched to a personal account, or deleted. Keep what we
        // have, drop links that can no longer work, and try again next week.
        result.notFound += 1;
        await this.prisma.creatorProspect.update({
          where: { id: prospect.id },
          data: {
            graphFetchedAt: now,
            avatarUrl: this.isHosted(prospect.avatarUrl, cfg.baseUrl)
              ? prospect.avatarUrl
              : null,
          },
        });
      } else {
        // Anything else may be Instagram's side (unknown/transient errors).
        // Leave the creator as it is and come back in about a day, without
        // putting it at the front of every hourly batch.
        await this.prisma.creatorProspect.update({
          where: { id: prospect.id },
          data: {
            graphFetchedAt: new Date(
              now.getTime() - Math.max(cfg.refreshDays - 1, 0) * DAY_MS,
            ),
          },
        });
      }
      return 'ok';
    }

    const previous = (prospect.graphPayload ?? {}) as GraphDiscovery;
    const keep = new Set<string>();

    const avatarUrl = await this.hostAvatar(
      cfg,
      prospect.id,
      discovery.profile_picture_url,
      prospect.avatarUrl,
      result,
    );
    if (avatarUrl) keep.add(avatarUrl);

    const posts = discovery.media?.data ?? [];
    const previousHosted = new Map(
      (previous.media?.data ?? [])
        .filter((p) => p.id && p[HOSTED_IMAGE_FIELD])
        .map((p) => [p.id as string, p[HOSTED_IMAGE_FIELD] as string]),
    );
    await Promise.all(
      posts.slice(0, HOSTED_POSTS).map(async (post) => {
        const already = post.id ? previousHosted.get(post.id) : undefined;
        if (already && this.isHosted(already, cfg.baseUrl)) {
          post[HOSTED_IMAGE_FIELD] = already;
          keep.add(already);
          return;
        }
        const source = post.thumbnail_url ?? post.media_url;
        // A VIDEO's media_url is the video file itself; only use its thumbnail.
        if (!source || (post.media_type === 'VIDEO' && !post.thumbnail_url)) {
          return;
        }
        const url = await this.copy(
          cfg,
          `creators/instagram/${prospect.id}/posts/${safeKey(post.id ?? 'post')}`,
          source,
          result,
        );
        if (url) {
          post[HOSTED_IMAGE_FIELD] = url;
          keep.add(url);
        }
      }),
    );

    const metrics = metricsFromDiscovery(discovery);
    await this.prisma.creatorProspect.update({
      where: { id: prospect.id },
      data: {
        displayName: discovery.name || discovery.username || prospect.handle,
        followerEstimate: discovery.followers_count ?? undefined,
        avatarUrl: avatarUrl ?? null,
        biography: discovery.biography ?? undefined,
        website: discovery.website ?? undefined,
        mediaCount: discovery.media_count ?? undefined,
        engagementRate: metrics.engagementRate ?? undefined,
        averageLikes: metrics.averageLikes ?? undefined,
        averageComments: metrics.averageComments ?? undefined,
        averageViews: metrics.averageViews ?? undefined,
        metricSampleSize: metrics.sampleSize,
        graphFetchedAt: now,
        graphPayload: discovery,
      },
    });
    result.refreshed += 1;

    // Remove our copies that are no longer shown (old avatar, posts that
    // dropped out of the latest three). Best effort.
    const stale = [
      prospect.avatarUrl,
      ...(previous.media?.data ?? []).map((p) => p[HOSTED_IMAGE_FIELD]),
    ].filter(
      (u): u is string => !!u && this.isHosted(u, cfg.baseUrl) && !keep.has(u),
    );
    await Promise.all(stale.map((u) => this.remove(cfg, u)));
    return 'ok';
  }

  private isHosted(url: string | null | undefined, baseUrl: string) {
    return !!url && url.startsWith(`${baseUrl}/`);
  }

  private async hostAvatar(
    cfg: Config,
    prospectId: string,
    source: string | undefined | null,
    current: string | null,
    result: CreatorMediaResult,
  ) {
    if (!source) return this.isHosted(current, cfg.baseUrl) ? current : null;
    const image = await this.download(source);
    if (!image) {
      result.imageErrors += 1;
      return this.isHosted(current, cfg.baseUrl) ? current : null;
    }
    // Content-addressed, so CloudFront can cache it forever and a new
    // profile photo gets a new URL.
    const hash = createHash('sha256')
      .update(image.buffer)
      .digest('hex')
      .slice(0, 16);
    const key = `creators/instagram/${prospectId}/avatar-${hash}.${image.ext}`;
    const url = `${cfg.baseUrl}/${key}`;
    if (url === current) return url;
    await this.put(cfg, key, image);
    result.imagesUploaded += 1;
    return url;
  }

  private async copy(
    cfg: Config,
    keyWithoutExt: string,
    source: string,
    result: CreatorMediaResult,
  ) {
    const image = await this.download(source);
    if (!image) {
      result.imageErrors += 1;
      return null;
    }
    const key = `${keyWithoutExt}.${image.ext}`;
    await this.put(cfg, key, image);
    result.imagesUploaded += 1;
    return `${cfg.baseUrl}/${key}`;
  }

  private async download(source: string) {
    try {
      const res = await fetch(source, { signal: AbortSignal.timeout(15_000) });
      if (!res.ok) return null;
      const type = res.headers.get('content-type')?.split(';')[0].trim() ?? '';
      if (!type.startsWith('image/')) return null;
      const buffer = Buffer.from(await res.arrayBuffer());
      if (!buffer.length || buffer.length > MAX_IMAGE_BYTES) return null;
      const ext =
        type === 'image/png' ? 'png' : type === 'image/webp' ? 'webp' : 'jpg';
      return { buffer, type, ext };
    } catch {
      return null;
    }
  }

  private async put(
    cfg: Config,
    key: string,
    image: { buffer: Buffer; type: string },
  ) {
    await this.s3!.send(
      new PutObjectCommand({
        Bucket: cfg.bucket,
        Key: key,
        Body: image.buffer,
        ContentType: image.type,
        CacheControl: 'public, max-age=31536000, immutable',
      }),
    );
  }

  private async remove(cfg: Config, url: string) {
    try {
      await this.s3!.send(
        new DeleteObjectCommand({
          Bucket: cfg.bucket,
          Key: url.slice(cfg.baseUrl.length + 1),
        }),
      );
    } catch (error) {
      this.logger.warn(
        `creator-media: could not delete ${url}: ${String(error)}`,
      );
    }
  }
}

function safeKey(value: string) {
  return value.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || 'post';
}
