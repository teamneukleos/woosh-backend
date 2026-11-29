import { SupplyService } from './supply.service';

/** Typeahead suggestions (discovery search box + brief invite picker), Prisma mocked. */
describe('SupplyService.searchDiscoverySuggestions', () => {
  function claimed(id: string, followers: number | null, handle = id) {
    return {
      id,
      displayName: `Creator ${id}`,
      socialAccounts: [
        {
          handle,
          channel: 'INSTAGRAM',
          snapshots: followers == null ? [] : [{ followers }],
        },
      ],
    };
  }
  function prospect(id: string, followerEstimate: number) {
    return {
      id,
      handle: id,
      displayName: null,
      channel: 'INSTAGRAM',
      followerEstimate,
      status: 'UNCLAIMED',
    };
  }

  type FindManyArgs = { where: Record<string, unknown>; take?: number };
  const argsOf = (fn: jest.Mock) => (fn.mock.calls[0] as [FindManyArgs])[0];

  function setup(claimedRows: unknown[], prospectRows: unknown[]) {
    const prisma = {
      creatorProfile: { findMany: jest.fn().mockResolvedValue(claimedRows) },
      creatorProspect: { findMany: jest.fn().mockResolvedValue(prospectRows) },
    };
    const service = new SupplyService(
      prisma as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    return { service, prisma };
  }

  it('needs two characters and ignores a leading @', async () => {
    const { service, prisma } = setup([], []);
    await expect(service.searchDiscoverySuggestions('@a')).resolves.toEqual([]);
    expect(prisma.creatorProfile.findMany).not.toHaveBeenCalled();

    await service.searchDiscoverySuggestions('  @ado ');
    const where = argsOf(prisma.creatorProspect.findMany).where;
    expect(JSON.stringify(where)).toContain('"contains":"ado"');
  });

  it('applies the same eligibility as discovery', async () => {
    const { service, prisma } = setup([], []);
    await service.searchDiscoverySuggestions('ado');

    const claimedWhere = argsOf(prisma.creatorProfile.findMany).where;
    expect(claimedWhere).toMatchObject({
      profileVisible: true,
      marketplaceStatus: 'PUBLISHED',
      socialAccounts: {
        some: {
          status: 'ACTIVE',
          snapshots: { some: { source: { not: 'manual_unverified' } } },
        },
      },
    });

    const prospectWhere = argsOf(prisma.creatorProspect.findMany).where;
    expect(prospectWhere).toMatchObject({
      status: { in: ['UNCLAIMED', 'CLAIM_PENDING'] },
      graphStatus: 'ok',
      followerEstimate: { not: null },
    });
    expect((prospectWhere.AND as unknown[])[0]).toEqual({
      OR: [{ engagementRate: { gt: 0 } }, { averageLikes: { gt: 0 } }],
    });
  });

  it('balances claimed and unclaimed results and orders by followers', async () => {
    const { service } = setup(
      [
        claimed('c1', 500),
        claimed('c2', 90_000),
        claimed('c3', null),
        claimed('c4', 10),
        claimed('c5', 20),
      ],
      Array.from({ length: 8 }, (_, i) =>
        prospect(`p${i}`, 100_000 - i * 1000),
      ),
    );
    const result = await service.searchDiscoverySuggestions('creator', 8);

    expect(result).toHaveLength(8);
    expect(result.filter((r) => r.type === 'claimed')).toHaveLength(4);
    expect(result.filter((r) => r.type === 'prospect')).toHaveLength(4);
    // Highest-followed claimed creators are kept; the null-follower one is dropped.
    expect(result.filter((r) => r.type === 'claimed').map((r) => r.id)).toEqual(
      ['c2', 'c1', 'c5', 'c4'],
    );
    const followers = result.map((r) => r.followers ?? -1);
    expect(followers).toEqual([...followers].sort((a, b) => b - a));
  });

  it('gives spare slots to the other side when one side has few matches', async () => {
    const { service } = setup(
      [claimed('c1', 1013)],
      Array.from({ length: 8 }, (_, i) => prospect(`p${i}`, 50_000 - i)),
    );
    const result = await service.searchDiscoverySuggestions('creator', 8);
    expect(result).toHaveLength(8);
    expect(result.filter((r) => r.type === 'claimed').map((r) => r.id)).toEqual(
      ['c1'],
    );
    expect(result.filter((r) => r.type === 'prospect')).toHaveLength(7);
  });

  it('returns follower counts, labels prospect metrics unverified, and clamps the limit', async () => {
    const { service, prisma } = setup(
      [claimed('c1', 1200, 'zack')],
      [prospect('p1', 40_807)],
    );
    const result = await service.searchDiscoverySuggestions('za', 999);
    expect(argsOf(prisma.creatorProspect.findMany).take).toBe(25);
    expect(result).toEqual([
      {
        id: 'p1',
        type: 'prospect',
        displayName: '@p1',
        handle: 'p1',
        channel: 'INSTAGRAM',
        followers: 40_807,
        metricsVerified: false,
        status: 'UNCLAIMED',
      },
      {
        id: 'c1',
        type: 'claimed',
        displayName: 'Creator c1',
        handle: 'zack',
        channel: 'INSTAGRAM',
        followers: 1200,
        metricsVerified: true,
        status: 'CLAIMED',
      },
    ]);
  });

  it('uses the primary (most-followed) account of a claimed creator', async () => {
    const { service } = setup(
      [
        {
          id: 'c1',
          displayName: 'Multi',
          socialAccounts: [
            {
              handle: 'small',
              channel: 'TIKTOK',
              snapshots: [{ followers: 10 }],
            },
            {
              handle: 'big',
              channel: 'INSTAGRAM',
              snapshots: [{ followers: 5000 }],
            },
          ],
        },
      ],
      [],
    );
    const [only] = await service.searchDiscoverySuggestions('multi');
    expect(only).toMatchObject({
      handle: 'big',
      channel: 'INSTAGRAM',
      followers: 5000,
    });
  });
});
