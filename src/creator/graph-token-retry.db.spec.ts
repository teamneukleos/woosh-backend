import { Prisma } from '@prisma/client';
import {
  discoveryToProspectRecord,
  isRateLimited,
} from '../../scripts/instagram-graph-client';
import type { GraphDiscovery } from '../../scripts/instagram-graph-metrics';
import { PrismaService } from '../prisma/prisma.service';
import {
  createCreator,
  createTestPrisma,
  describeWithDb,
  resetDatabase,
} from '../test-support/finance-db';
import {
  retryTokenFailures,
  selectTokenFailures,
  type RetryDeps,
} from './graph-token-retry';

/**
 * Token-failure retry against a real, disposable local Postgres. Graph is never called:
 * `fetchDiscovery` is a fake, and the avatar uploader is stubbed so Cloudinary is not used.
 */
describeWithDb('Graph token-failure retry (real database)', () => {
  let prisma: PrismaService;

  beforeAll(async () => {
    prisma = createTestPrisma();
    await prisma.$connect();
  });
  afterAll(() => prisma.$disconnect());
  beforeEach(() => resetDatabase(prisma));

  const expired = {
    error: {
      code: 190,
      error_subcode: 463,
      type: 'OAuthException',
      message:
        'Error validating access token: Session has expired on Monday, 16-Nov-26',
    },
  };
  const noBusinessDiscovery = {
    error: {
      code: 100,
      type: 'OAuthException',
      message:
        '(#100) Tried accessing nonexisting field (business_discovery) on node type (User)',
    },
  };
  const cannotFindUser = {
    error: {
      code: 110,
      error_subcode: 2207013,
      type: 'OAuthException',
      message: 'Invalid user id',
      error_user_title: 'Cannot find User',
    },
  };

  const discovery = (username: string, followers: number): GraphDiscovery => ({
    id: `ig_${username}`,
    username,
    name: `${username} name`,
    biography: 'Lagos food creator',
    followers_count: followers,
    media_count: 3,
    profile_picture_url: 'https://cdn.example/avatar.jpg',
    media: {
      data: [
        {
          id: 'm1',
          like_count: 120,
          comments_count: 10,
          media_type: 'IMAGE',
          media_url: 'https://cdn.example/1.jpg',
        },
        {
          id: 'm2',
          like_count: 80,
          comments_count: 6,
          media_type: 'IMAGE',
          media_url: 'https://cdn.example/2.jpg',
        },
      ],
    },
  });

  async function seed() {
    const make = (
      handle: string,
      data: Partial<Prisma.CreatorProspectUncheckedCreateInput> = {},
    ) =>
      prisma.creatorProspect.create({
        data: { channel: 'INSTAGRAM', handle, locationCountry: 'NG', ...data },
      });
    const owner = await createCreator(prisma);
    const rows = {
      // Selected: the three groups found on staging.
      bdUnavailable: await make('bd.unavailable', {
        graphStatus: 'error',
        graphPayload: noBusinessDiscovery,
        followerEstimate: 5000,
        engagementRate: 2.5,
        averageLikes: 120,
      }),
      expiredNoFollowers: await make('expired.nofollowers', {
        graphStatus: 'ok',
        graphPayload: expired,
      }),
      expiredWithFollowers: await make('expired.withfollowers', {
        graphStatus: 'ok',
        graphPayload: expired,
        followerEstimate: 9000,
        averageLikes: 300,
      }),
      // Excluded.
      notFound: await make('not.found', {
        graphStatus: 'error',
        graphPayload: cannotFindUser,
      }),
      notFoundMislabelled: await make('not.found.ok', {
        graphStatus: 'ok',
        graphPayload: cannotFindUser,
      }),
      transient: await make('transient', {
        graphStatus: 'error',
        graphPayload: {
          error: { code: 2, message: 'An unexpected error has occurred.' },
        },
      }),
      enriched: await make('already.enriched', {
        graphStatus: 'ok',
        graphPayload: discovery(
          'already.enriched',
          4000,
        ) as Prisma.InputJsonValue,
        followerEstimate: 4000,
      }),
      claimed: await make('claimed.expired', {
        graphStatus: 'ok',
        graphPayload: expired,
        status: 'CLAIMED',
        claimedProfileId: owner.profile.id,
      }),
      tiktok: await prisma.creatorProspect.create({
        data: {
          channel: 'TIKTOK',
          handle: 'tiktok.expired',
          graphStatus: 'ok',
          graphPayload: expired,
        },
      }),
      unenriched: await make('never.looked.up'),
    };
    return rows;
  }

  const snapshot = () =>
    prisma.creatorProspect.findMany({ orderBy: { id: 'asc' } });

  function deps(
    over: Partial<RetryDeps> = {},
  ): RetryDeps & { fetchDiscovery: jest.Mock } {
    return {
      prisma,
      dryRun: false,
      fetchDiscovery: jest.fn(),
      // The real enrichment mapping, with the Cloudinary upload stubbed.
      buildRecord: (d, handle, country) =>
        discoveryToProspectRecord(d, handle, country, (_url, h) =>
          Promise.resolve(`https://res.example/${h}.jpg`),
        ),
      isRateLimited,
      ...over,
    } as RetryDeps & { fetchDiscovery: jest.Mock };
  }

  it('selects only token failures: the 100/business_discovery and 190 groups', async () => {
    const rows = await seed();
    const selected = await selectTokenFailures(prisma);
    expect(selected.map((c) => c.id).sort()).toEqual(
      [
        rows.bdUnavailable.id,
        rows.expiredNoFollowers.id,
        rows.expiredWithFollowers.id,
      ].sort(),
    );
    expect(
      Object.fromEntries(selected.map((c) => [c.handle, c.reason])),
    ).toEqual({
      'bd.unavailable': 'business_discovery_unavailable',
      'expired.nofollowers': 'expired_or_invalid_token',
      'expired.withfollowers': 'expired_or_invalid_token',
    });
  });

  it('dry run reports the exact selection without Graph calls or writes', async () => {
    const rows = await seed();
    const before = await snapshot();
    const d = deps({ dryRun: true });

    const summary = await retryTokenFailures(d);

    expect(d.fetchDiscovery).not.toHaveBeenCalled();
    expect(await snapshot()).toEqual(before);
    expect(summary).toMatchObject({
      dryRun: true,
      selected: 3,
      byReason: {
        expired_or_invalid_token: 2,
        business_discovery_unavailable: 1,
      },
      processed: 0,
      updated: 0,
    });
    expect(summary.candidates.map((c) => c.id).sort()).toEqual(
      [
        rows.bdUnavailable.id,
        rows.expiredNoFollowers.id,
        rows.expiredWithFollowers.id,
      ].sort(),
    );
  });

  it('updates the existing records in place and leaves everything else untouched', async () => {
    const rows = await seed();
    const before = await snapshot();
    const d = deps();
    d.fetchDiscovery.mockImplementation((handle: string) =>
      Promise.resolve(
        handle === 'expired.nofollowers'
          ? { status: 400, body: cannotFindUser }
          : {
              status: 200,
              body: {
                business_discovery: discovery(
                  handle,
                  handle === 'bd.unavailable' ? 6100 : 9500,
                ),
              },
            },
      ),
    );

    const summary = await retryTokenFailures(d);

    expect(summary).toMatchObject({
      selected: 3,
      processed: 3,
      updated: 2,
      profileErrors: 1,
      skippedChanged: 0,
      stoppedReason: null,
    });
    const looked = (d.fetchDiscovery.mock.calls as Array<[string]>).map(
      ([h]) => h,
    );
    expect(looked.sort()).toEqual([
      'bd.unavailable',
      'expired.nofollowers',
      'expired.withfollowers',
    ]);
    // No new rows, same ids, handles still unique.
    const after = await snapshot();
    expect(after.map((r) => r.id)).toEqual(before.map((r) => r.id));

    const fixed = await prisma.creatorProspect.findUniqueOrThrow({
      where: { id: rows.bdUnavailable.id },
    });
    expect(fixed).toMatchObject({
      handle: 'bd.unavailable',
      graphStatus: 'ok',
      followerEstimate: 6100,
      displayName: 'bd.unavailable name',
      biography: 'Lagos food creator',
      avatarUrl: 'https://res.example/bd.unavailable.jpg',
      locationCountry: 'NG',
      averageLikes: 100,
      metricSampleSize: 2,
    });
    expect((fixed.graphPayload as { username: string }).username).toBe(
      'bd.unavailable',
    );
    expect(Number(fixed.engagementRate)).toBeGreaterThan(0);

    // A real "Cannot find User" answer is stored exactly as the enrichment run stores it.
    const gone = await prisma.creatorProspect.findUniqueOrThrow({
      where: { id: rows.expiredNoFollowers.id },
    });
    expect(gone).toMatchObject({
      graphStatus: 'error',
      graphPayload: cannotFindUser,
    });

    // Excluded rows are byte-for-byte unchanged.
    for (const key of [
      'notFound',
      'notFoundMislabelled',
      'transient',
      'enriched',
      'claimed',
      'tiktok',
      'unenriched',
    ] as const) {
      const id = rows[key].id;
      expect([key, after.find((r) => r.id === id)]).toEqual([
        key,
        before.find((r) => r.id === id),
      ]);
    }

    // Re-running finds nothing left to retry.
    expect(await selectTokenFailures(prisma)).toEqual([]);
  });

  it('stops without writing when the token is still invalid', async () => {
    await seed();
    const before = await snapshot();
    const d = deps();
    d.fetchDiscovery.mockResolvedValue({ status: 400, body: expired });

    const summary = await retryTokenFailures(d);

    expect(summary).toMatchObject({
      stoppedReason: 'token_still_invalid',
      processed: 0,
      updated: 0,
    });
    expect(d.fetchDiscovery).toHaveBeenCalledTimes(1);
    expect(await snapshot()).toEqual(before);

    d.fetchDiscovery.mockReset();
    d.fetchDiscovery.mockResolvedValue({
      status: 400,
      body: noBusinessDiscovery,
    });
    await expect(retryTokenFailures(d)).resolves.toMatchObject({
      stoppedReason: 'token_still_invalid',
    });
    expect(await snapshot()).toEqual(before);
  });

  it('stops without writing on a rate limit, and honours the run limit', async () => {
    await seed();
    const before = await snapshot();
    const d = deps();
    d.fetchDiscovery.mockResolvedValue({
      status: 429,
      body: {
        error: { code: 4, message: 'Application request limit reached' },
      },
    });
    await expect(retryTokenFailures(d)).resolves.toMatchObject({
      stoppedReason: 'rate_limited',
      processed: 0,
    });
    expect(await snapshot()).toEqual(before);

    const limited = deps({ limit: 1 });
    limited.fetchDiscovery.mockImplementation((handle: string) =>
      Promise.resolve({
        status: 200,
        body: { business_discovery: discovery(handle, 1000) },
      }),
    );
    await expect(retryTokenFailures(limited)).resolves.toMatchObject({
      processed: 1,
      updated: 1,
      stoppedReason: 'limit_reached',
    });
    expect(limited.fetchDiscovery).toHaveBeenCalledTimes(1);
    expect(await selectTokenFailures(prisma)).toHaveLength(2);
  });

  it('never overwrites a record that changed after it was selected', async () => {
    const rows = await seed();
    const d = deps();
    d.fetchDiscovery.mockImplementation(async (handle: string) => {
      if (handle === 'bd.unavailable') {
        // Another run updates this record while the lookup is in flight.
        await prisma.creatorProspect.update({
          where: { id: rows.bdUnavailable.id },
          data: { displayName: 'Updated elsewhere' },
        });
      }
      return {
        status: 200,
        body: { business_discovery: discovery(handle, 7000) },
      };
    });

    const summary = await retryTokenFailures(d);

    expect(summary).toMatchObject({ updated: 2, skippedChanged: 1 });
    expect(
      await prisma.creatorProspect.findUniqueOrThrow({
        where: { id: rows.bdUnavailable.id },
      }),
    ).toMatchObject({ displayName: 'Updated elsewhere', graphStatus: 'error' });
  });
});
