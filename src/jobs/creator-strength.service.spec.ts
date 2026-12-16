/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call -- Prisma is a hand-rolled fake read back through jest mock calls. */
import { CreatorStrengthService } from './creator-strength.service';

const isSql = (v: unknown): v is { values: unknown[] } =>
  Boolean(v) && typeof v === 'object' && 'strings' in v! && 'values' in v;

const NOW = new Date('2026-12-15T12:00:00Z');
const daysAgo = (d: number) =>
  new Date(NOW.getTime() - d * 86_400_000).toISOString();

function prospect(id: string, likes: number[], followers = 10_000) {
  return {
    id,
    followerEstimate: null,
    graphFetchedAt: NOW,
    updatedAt: NOW,
    graphPayload: {
      followers_count: followers,
      media: {
        data: likes.map((l, i) => ({
          timestamp: daysAgo(3 + i * 5),
          like_count: l,
          comments_count: Math.round(l / 20),
          media_type: 'IMAGE',
        })),
      },
    },
    strengthScore: null as number | null,
    strengthBreakdown: null as unknown,
  };
}

describe('CreatorStrengthService', () => {
  let rows: ReturnType<typeof prospect>[];
  let prisma: {
    creatorProspect: { findMany: jest.Mock };
    $executeRaw: jest.Mock;
  };
  let service: CreatorStrengthService;

  beforeEach(() => {
    rows = [
      prospect('a', [100, 120, 110]),
      prospect('b', [500, 520, 480, 510]),
      prospect('c', [50, 40, 60]),
      prospect('d', [10]), // one post: not enough data
    ];
    prisma = {
      creatorProspect: {
        // One page, then empty: the service pages by cursor.
        findMany: jest.fn(({ cursor }: { cursor?: unknown }) =>
          Promise.resolve(cursor ? [] : rows),
        ),
      },
      $executeRaw: jest.fn().mockResolvedValue(1),
    };
    service = new CreatorStrengthService(prisma as never);
  });

  const written = () =>
    prisma.$executeRaw.mock.calls.flatMap((call) =>
      (call.slice(1) as unknown[]).flatMap((v) => (isSql(v) ? v.values : [v])),
    );

  it('scores everyone and writes each score with its breakdown', async () => {
    const result = await service.run(NOW);

    expect(result).toEqual({
      creators: 4,
      scored: 3,
      notEnoughData: 1,
      updated: 4,
    });
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
    const values = written();
    // id, score, breakdown per row, then the timestamp.
    const b = values.indexOf('b');
    expect(typeof values[b + 1]).toBe('number');
    expect(JSON.parse(values[b + 2] as string)).toMatchObject({
      version: 1,
      status: 'ok',
      reach: { basis: 'engagements' },
    });
    const d = values.indexOf('d');
    expect(values[d + 1]).toBeNull();
    expect(JSON.parse(values[d + 2] as string)).toEqual({
      version: 1,
      status: 'not_enough_data',
      reason: 'too_few_posts',
      qualifyingPosts: 1,
    });
    expect(values).toContain(NOW);
  });

  it('writes nothing when no score changed', async () => {
    await service.run(NOW);
    const values = written();
    for (const row of rows) {
      const i = values.indexOf(row.id);
      row.strengthScore = values[i + 1] as number | null;
      // Postgres hands jsonb back with its own key order.
      const parsed = JSON.parse(values[i + 2] as string) as Record<
        string,
        unknown
      >;
      row.strengthBreakdown = Object.fromEntries(
        Object.entries(parsed).reverse(),
      );
    }
    prisma.$executeRaw.mockClear();

    const result = await service.run(NOW);

    expect(result.updated).toBe(0);
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
  });
});
