import type { GraphMedia } from './instagram-graph-metrics';
import {
  percentileRank,
  quantile,
  scoreStrength,
  sizeTier,
  strengthInputs,
  type StrengthInputs,
} from './strength-score';

const AS_OF = new Date('2026-12-15T12:00:00Z');
const daysAgo = (d: number) =>
  new Date(AS_OF.getTime() - d * 86_400_000).toISOString();

function post(
  age: number,
  likes: number | null,
  comments = 0,
  extra: Partial<GraphMedia> = {},
): GraphMedia {
  return {
    timestamp: daysAgo(age),
    like_count: likes,
    comments_count: comments,
    media_type: 'IMAGE',
    ...extra,
  };
}
const reel = (age: number, likes: number, comments: number, views: number) =>
  post(age, likes, comments, {
    media_type: 'VIDEO',
    media_product_type: 'REELS',
    view_count: views,
  });

function ok(inputs: StrengthInputs) {
  if (inputs.status !== 'ok')
    throw new Error(`expected ok, got ${inputs.reason}`);
  return inputs;
}

describe('strengthInputs', () => {
  it('counts only posts 2–90 days old with visible likes', () => {
    const result = strengthInputs(
      {
        followers_count: 1000,
        media: {
          data: [
            post(1, 999), // too new
            post(3, 10),
            post(10, 20),
            post(20, 30, 0, { like_count: undefined }), // likes hidden
            post(100, 999), // too old
          ],
        },
      },
      AS_OF,
    );
    expect(result).toEqual({
      status: 'not_enough_data',
      reason: 'too_few_posts',
      qualifyingPosts: 2,
    });
  });

  it('needs a follower count', () => {
    expect(
      strengthInputs(
        {
          followers_count: 0,
          media: { data: [post(3, 1), post(4, 1), post(5, 1)] },
        },
        AS_OF,
      ),
    ).toMatchObject({ status: 'not_enough_data', reason: 'no_followers' });
  });

  it('uses the stored follower estimate when the payload has none', () => {
    const inputs = strengthInputs(
      { media: { data: [post(3, 100), post(4, 100), post(5, 100)] } },
      AS_OF,
      26_863,
    );
    expect(inputs).toMatchObject({
      status: 'ok',
      followers: 26_863,
      tier: '10k_50k',
    });
  });

  it('uses median reel views and comments per 1k views when 3+ reels have views', () => {
    const inputs = ok(
      strengthInputs(
        {
          followers_count: 100_000,
          media: {
            data: [
              reel(3, 1000, 30, 10_000),
              reel(5, 2000, 30, 50_000), // a viral reel does not move the median
              reel(8, 1000, 40, 20_000),
              post(9, 800, 10),
            ],
          },
        },
        AS_OF,
      ),
    );
    expect(inputs.reach).toEqual({ basis: 'views', raw: 20_000 });
    // reels only: 100 comments / 80,000 views × 1000
    expect(inputs.intent).toEqual({ basis: 'views', raw: 1.25 });
    expect(inputs.typicalViews).toBe(20_000);
    expect(inputs.tier).toBe('50k_250k');
  });

  it('falls back to engagements and comments per 1k likes without reel views', () => {
    const inputs = ok(
      strengthInputs(
        {
          followers_count: 5000,
          media: {
            data: [post(3, 100, 10), post(4, 200, 20), post(5, 300, 30)],
          },
        },
        AS_OF,
      ),
    );
    expect(inputs.reach).toEqual({ basis: 'engagements', raw: 220 });
    expect(inputs.intent).toEqual({ basis: 'likes', raw: 100 });
    expect(inputs.response.raw).toBeCloseTo(220 / 5000);
    expect(inputs.tier).toBe('under_10k');
  });

  it('scores consistency from the 25th percentile and frequency over 90 days', () => {
    // 24 posts across 90 days, then an older one, so no extrapolation.
    const data = [
      ...Array.from({ length: 24 }, (_, i) =>
        post(3 + i * 3.5, i % 2 ? 100 : 60),
      ),
      post(120, 100),
    ];
    const { reliability } = ok(
      strengthInputs({ followers_count: 1000, media: { data } }, AS_OF),
    );
    expect(reliability.postsPer90Days).toBe(24);
    expect(reliability.frequency).toBeCloseTo(24 / 36);
    // 25th percentile of twelve 60s and twelve 100s is 60, median 80.
    expect(reliability.consistency).toBeCloseTo(0.75);
    expect(reliability.raw).toBeCloseTo(0.7 * 0.75 + 0.3 * (24 / 36));
  });

  it('extrapolates frequency when every fetched post is inside the window', () => {
    // 25 posts (Graph's page) within 25 days: about 90 posts per 90 days.
    const data = Array.from({ length: 25 }, (_, i) => post(i + 1, 100));
    const { reliability } = ok(
      strengthInputs({ followers_count: 1000, media: { data } }, AS_OF),
    );
    expect(reliability.postsPer90Days).toBeCloseTo(90);
    expect(reliability.frequency).toBe(1);
  });
});

describe('percentile helpers', () => {
  it('ranks as % of values strictly below', () => {
    expect(percentileRank([1, 2, 3, 4], 3)).toBe(50);
    expect(percentileRank([1, 2, 3, 4], 1)).toBe(0);
    expect(percentileRank([1, 2, 3, 4], 9)).toBe(100);
  });

  it('interpolates quantiles', () => {
    expect(quantile([60, 100], 0.25)).toBe(70);
    expect(quantile([1, 2, 3, 4, 5], 0.5)).toBe(3);
  });

  it('puts creators in size tiers', () => {
    expect(sizeTier(9_999)).toBe('under_10k');
    expect(sizeTier(10_000)).toBe('10k_50k');
    expect(sizeTier(6_100_000)).toBe('1m_plus');
  });
});

describe('scoreStrength', () => {
  const okInputs = (
    over: Partial<Extract<StrengthInputs, { status: 'ok' }>>,
  ): StrengthInputs => ({
    status: 'ok',
    followers: 1000,
    tier: 'under_10k',
    qualifyingPosts: 12,
    reach: { basis: 'engagements', raw: 100 },
    response: { raw: 0.05 },
    intent: { basis: 'likes', raw: 10 },
    reliability: {
      consistency: 0.5,
      frequency: 0.5,
      postsPer90Days: 18,
      raw: 0.5,
    },
    typicalViews: null,
    typicalLikes: 90,
    ...over,
  });

  it('ranks each part and combines them with the weights', () => {
    const scores = scoreStrength([
      {
        id: 'a',
        inputs: okInputs({ reach: { basis: 'engagements', raw: 10 } }),
      },
      {
        id: 'b',
        inputs: okInputs({ reach: { basis: 'engagements', raw: 20 } }),
      },
      {
        id: 'c',
        inputs: okInputs({ reach: { basis: 'engagements', raw: 30 } }),
      },
      {
        id: 'd',
        inputs: okInputs({
          reach: { basis: 'engagements', raw: 40 },
          response: { raw: 0.09 },
          intent: { basis: 'likes', raw: 50 },
          reliability: {
            consistency: 0.6,
            frequency: 2 / 3,
            postsPer90Days: 24,
            raw: 0.62,
          },
        }),
      },
      {
        id: 'skip',
        inputs: {
          status: 'not_enough_data',
          reason: 'too_few_posts',
          qualifyingPosts: 1,
        },
      },
    ]);

    expect(scores.has('skip')).toBe(false);
    const d = scores.get('d')!;
    // Better than 3 of 4 on reach, response and intent; reliability 62.
    expect(d.reach).toEqual({ score: 75, points: 30 });
    expect(d.response).toEqual({ score: 75, points: 18.8 });
    expect(d.intent).toEqual({ score: 75, points: 15 });
    expect(d.reliability).toEqual({ score: 62, points: 9.3 });
    expect(d.strength).toBe(Math.round(30 + 18.75 + 15 + 9.3));
    expect(d.strongerThan).toBe(75);
    expect(scores.get('a')!.reach.score).toBe(0);
  });

  it('ranks response only within the same size tier, and views and likes bases apart', () => {
    const scores = scoreStrength([
      {
        id: 'small',
        inputs: okInputs({ tier: 'under_10k', response: { raw: 0.08 } }),
      },
      {
        id: 'small2',
        inputs: okInputs({ tier: 'under_10k', response: { raw: 0.02 } }),
      },
      {
        id: 'big',
        inputs: okInputs({
          tier: '1m_plus',
          response: { raw: 0.011 },
          intent: { basis: 'views', raw: 3.1 },
        }),
      },
      {
        id: 'big2',
        inputs: okInputs({
          tier: '1m_plus',
          response: { raw: 0.005 },
          intent: { basis: 'views', raw: 1 },
        }),
      },
    ]);
    // 1.1% beats the other 1M+ account even though the small accounts' rates are higher.
    expect(scores.get('big')!.response.score).toBe(50);
    expect(scores.get('small2')!.response.score).toBe(0);
    expect(scores.get('big')!.intent.score).toBe(50);
  });
});
