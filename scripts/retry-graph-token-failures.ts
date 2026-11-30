import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { retryTokenFailures } from '../src/creator/graph-token-retry';
import {
  discoveryToProspectRecord,
  fetchDiscovery,
  isRateLimited,
} from './instagram-graph-client';

/**
 * Retry business_discovery only for prospects whose stored lookup failed on the access
 * token (expired/invalid token, or business_discovery unavailable to the token).
 * "Cannot find User" and other profile-level results are never retried.
 *
 *   npm run graph:retry-token-failures -- --dry-run    # list selected records only
 *   npm run graph:retry-token-failures -- --execute    # call Graph and update them
 *
 * Optional: META_GRAPH_LIMIT (max lookups this run), META_GRAPH_DELAY_MS (default 400).
 * Re-running is safe: retried records no longer match the selection.
 */
async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const execute = process.argv.includes('--execute');
  if (dryRun === execute) {
    throw new Error('Pass exactly one of --dry-run or --execute.');
  }

  const igUserId = process.env.META_IG_USER_ID?.trim();
  const token = process.env.META_IG_USER_ACCESS_TOKEN?.trim();
  const version = process.env.META_GRAPH_VERSION?.trim() || 'v26.0';
  if (execute && (!igUserId || !token)) {
    throw new Error(
      'Set META_IG_USER_ID and META_IG_USER_ACCESS_TOKEN before --execute.',
    );
  }
  const limit = process.env.META_GRAPH_LIMIT
    ? Number(process.env.META_GRAPH_LIMIT)
    : undefined;
  const delayMs = Number(process.env.META_GRAPH_DELAY_MS ?? '400');

  const prisma = new PrismaClient();
  try {
    const summary = await retryTokenFailures({
      prisma,
      dryRun,
      limit,
      delayMs,
      fetchDiscovery: (handle) =>
        fetchDiscovery({ igUserId: igUserId!, token: token!, version, handle }),
      buildRecord: (discovery, handle, locationCountry) =>
        discoveryToProspectRecord(discovery, handle, locationCountry),
      isRateLimited,
    });
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
