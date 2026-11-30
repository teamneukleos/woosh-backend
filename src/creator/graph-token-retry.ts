import {
  Prisma,
  ProspectStatus,
  SocialChannel,
  type PrismaClient,
} from '@prisma/client';

/**
 * Re-run Instagram business_discovery only for prospects whose stored lookup failed
 * because of the access token, not because of the creator. Those lookups never reached
 * the profile, so their stored result says nothing about the account.
 *
 * Profile-level answers such as "Cannot find User" (110/2207013) are never retried.
 * Writes go to the selected record by id and only if it has not changed since it was
 * selected, so a retry can never create a duplicate or overwrite newer data.
 */

export type TokenFailureReason =
  'expired_or_invalid_token' | 'business_discovery_unavailable';

type GraphError = {
  code?: unknown;
  error_subcode?: unknown;
  message?: unknown;
};
const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** Why a stored (or fresh) Graph response is a token/access failure, or null if it is not one. */
export function tokenFailureReason(
  payload: unknown,
): TokenFailureReason | null {
  if (!isRecord(payload) || !isRecord(payload.error)) return null;
  if (payload.username) return null; // a real discovery result
  const error = payload.error as GraphError;
  const code = Number(error.code);
  const message = typeof error.message === 'string' ? error.message : '';
  // 190 = invalid/expired OAuth token (463 = expired session), 102 = API session.
  if (code === 190 || code === 102) return 'expired_or_invalid_token';
  // The token/IG user could not use business_discovery at all (seen on 26 Nov 2026).
  if (
    code === 100 &&
    /nonexisting field \(business_discovery\)/i.test(message)
  ) {
    return 'business_discovery_unavailable';
  }
  return null;
}

export type RetryCandidate = {
  id: string;
  handle: string;
  graphStatus: string | null;
  reason: TokenFailureReason;
  errorCode: number;
  locationCountry: string | null;
  updatedAt: Date;
};

const errorCodeFilter = (code: number): Prisma.CreatorProspectWhereInput[] => [
  { graphPayload: { path: ['error', 'code'], equals: code } },
  { graphPayload: { path: ['error', 'code'], equals: String(code) } },
];

/** Unclaimed Instagram prospects whose stored lookup failed on the token. */
export async function selectTokenFailures(
  prisma: Pick<PrismaClient, 'creatorProspect'>,
): Promise<RetryCandidate[]> {
  const rows = await prisma.creatorProspect.findMany({
    where: {
      channel: SocialChannel.INSTAGRAM,
      status: { not: ProspectStatus.CLAIMED },
      graphStatus: { in: ['ok', 'error'] },
      OR: [
        ...errorCodeFilter(190),
        ...errorCodeFilter(102),
        ...errorCodeFilter(100),
      ],
    },
    select: {
      id: true,
      handle: true,
      graphStatus: true,
      graphPayload: true,
      locationCountry: true,
      updatedAt: true,
    },
    orderBy: { id: 'asc' },
  });
  return rows.flatMap((row) => {
    const reason = tokenFailureReason(row.graphPayload);
    if (!reason) return [];
    const error = (row.graphPayload as { error: GraphError }).error;
    return [
      {
        id: row.id,
        handle: row.handle,
        graphStatus: row.graphStatus,
        reason,
        errorCode: Number(error.code),
        locationCountry: row.locationCountry,
        updatedAt: row.updatedAt,
      },
    ];
  });
}

type GraphBody = {
  business_discovery?: { username?: string } & Record<string, unknown>;
  error?: { code?: number; message?: string } & Record<string, unknown>;
};

export type RetryDeps = {
  prisma: Pick<PrismaClient, 'creatorProspect'>;
  dryRun: boolean;
  /** The existing enrichment call (fetchDiscovery in scripts/instagram-graph-client.ts). */
  fetchDiscovery: (
    handle: string,
  ) => Promise<{ status: number; body: GraphBody }>;
  /** The existing success mapping (discoveryToProspectRecord). */
  buildRecord: (
    discovery: NonNullable<GraphBody['business_discovery']>,
    handle: string,
    locationCountry: string | undefined,
  ) => Promise<Record<string, unknown> & { graphPayload: unknown }>;
  isRateLimited: (status: number, body: GraphBody) => boolean;
  limit?: number;
  delayMs?: number;
};

export type RetrySummary = {
  dryRun: boolean;
  selected: number;
  byReason: Record<TokenFailureReason, number>;
  candidates: Array<
    Pick<
      RetryCandidate,
      'id' | 'handle' | 'graphStatus' | 'reason' | 'errorCode'
    >
  >;
  processed: number;
  updated: number;
  profileErrors: number;
  unexpected: number;
  skippedChanged: number;
  stoppedReason:
    'rate_limited' | 'token_still_invalid' | 'limit_reached' | null;
};

export async function retryTokenFailures(
  deps: RetryDeps,
): Promise<RetrySummary> {
  const candidates = await selectTokenFailures(deps.prisma);
  const summary: RetrySummary = {
    dryRun: deps.dryRun,
    selected: candidates.length,
    byReason: {
      expired_or_invalid_token: 0,
      business_discovery_unavailable: 0,
    },
    candidates: candidates.map(
      ({ id, handle, graphStatus, reason, errorCode }) => ({
        id,
        handle,
        graphStatus,
        reason,
        errorCode,
      }),
    ),
    processed: 0,
    updated: 0,
    profileErrors: 0,
    unexpected: 0,
    skippedChanged: 0,
    stoppedReason: null,
  };
  for (const candidate of candidates) summary.byReason[candidate.reason] += 1;
  if (deps.dryRun) return summary; // no Graph calls, no writes

  const limit = deps.limit ?? Number.POSITIVE_INFINITY;
  for (const candidate of candidates) {
    if (summary.processed >= limit) {
      summary.stoppedReason = 'limit_reached';
      break;
    }
    const { status, body } = await deps.fetchDiscovery(candidate.handle);
    // Same stop rules as the enrichment run, plus: a token failure again means the
    // credentials are still wrong, so nothing is written and the run stops.
    if (deps.isRateLimited(status, body)) {
      summary.stoppedReason = 'rate_limited';
      break;
    }
    if (tokenFailureReason(body)) {
      summary.stoppedReason = 'token_still_invalid';
      break;
    }
    summary.processed += 1;

    // Only the selected record, and only if it is unchanged since selection.
    const sameRecord = { id: candidate.id, updatedAt: candidate.updatedAt };
    const discovery = body.business_discovery;
    if (discovery?.username) {
      const { graphPayload, ...fields } = await deps.buildRecord(
        discovery,
        candidate.handle,
        candidate.locationCountry ?? undefined,
      );
      const written = await deps.prisma.creatorProspect.updateMany({
        where: sameRecord,
        data: {
          ...(fields as Prisma.CreatorProspectUpdateManyMutationInput),
          graphPayload: graphPayload as Prisma.InputJsonValue,
        },
      });
      if (written.count === 1) summary.updated += 1;
      else summary.skippedChanged += 1;
    } else if (body.error) {
      // A real answer about the profile (e.g. it no longer exists): stored the same way
      // the enrichment script stores it.
      const written = await deps.prisma.creatorProspect.updateMany({
        where: sameRecord,
        data: {
          graphStatus: 'error',
          graphFetchedAt: new Date(),
          graphPayload: body as Prisma.InputJsonValue,
        },
      });
      if (written.count === 1) summary.profileErrors += 1;
      else summary.skippedChanged += 1;
    } else {
      summary.unexpected += 1;
    }

    if (deps.delayMs && deps.delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, deps.delayMs));
    }
  }
  return summary;
}
