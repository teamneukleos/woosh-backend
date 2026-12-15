import type { GraphDiscovery, GraphMedia } from './instagram-graph-metrics';

/**
 * Creator Strength Score (docs/creator-strength-score.pdf).
 *
 *   Strength = 0.40 × Reach + 0.25 × Response + 0.20 × Intent + 0.15 × Reliability
 *
 * Every part is 0–100. Reach, Response and Intent are percentile ranks against
 * other creators, so the score is computed for a whole population at once:
 * `strengthInputs` reads one creator's public posts, `scoreStrength` ranks them.
 */

export const STRENGTH_WEIGHTS = {
  reach: 0.4,
  response: 0.25,
  intent: 0.2,
  reliability: 0.15,
} as const;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** Likes have settled after two days. */
export const SETTLE_MS = 48 * HOUR_MS;
/** Only current performance counts. */
export const WINDOW_DAYS = 90;
export const MIN_POSTS = 3;
/** Three posts a week over the window counts as full frequency. */
export const FULL_FREQUENCY_POSTS = 36;

/** Response is ranked only against creators of similar size. */
export const SIZE_TIERS = [
  { tier: 'under_10k', below: 10_000 },
  { tier: '10k_50k', below: 50_000 },
  { tier: '50k_250k', below: 250_000 },
  { tier: '250k_1m', below: 1_000_000 },
  { tier: '1m_plus', below: Infinity },
] as const;
export type SizeTier = (typeof SIZE_TIERS)[number]['tier'];

export function sizeTier(followers: number): SizeTier {
  return SIZE_TIERS.find((t) => followers < t.below)!.tier;
}

export type StrengthInputs =
  | {
      status: 'not_enough_data';
      reason: 'no_followers' | 'too_few_posts';
      qualifyingPosts: number;
    }
  | {
      status: 'ok';
      followers: number;
      tier: SizeTier;
      qualifyingPosts: number;
      reach: { basis: 'views' | 'engagements'; raw: number };
      /** Median engagements ÷ followers, as a fraction (0.011 = 1.1%). */
      response: { raw: number };
      /** Comments per 1,000 views (or per 1,000 likes). */
      intent: { basis: 'views' | 'likes'; raw: number };
      reliability: {
        consistency: number;
        frequency: number;
        postsPer90Days: number;
        raw: number;
      };
      typicalViews: number | null;
      typicalLikes: number;
    };

export function median(values: number[]) {
  return quantile(values, 0.5);
}

/** Linear-interpolated quantile (same as a spreadsheet's PERCENTILE). */
export function quantile(values: number[], q: number) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

const isReel = (post: GraphMedia) =>
  post.media_product_type === 'REELS' || post.media_type === 'VIDEO';
const viewsOf = (post: GraphMedia) => post.view_count ?? post.play_count;
const timeOf = (post: GraphMedia) => {
  const t = post.timestamp ? Date.parse(post.timestamp) : NaN;
  return Number.isFinite(t) ? t : null;
};

/**
 * Raw numbers for one creator. `asOf` is when the posts were fetched
 * (graphFetchedAt), so a creator's stored data is judged as of that moment.
 * `fallbackFollowers` is used when the payload has no follower count
 * (Apify-sourced payloads keep it in CreatorProspect.followerEstimate).
 */
export function strengthInputs(
  discovery: GraphDiscovery,
  asOf: Date,
  fallbackFollowers?: number | null,
): StrengthInputs {
  const now = asOf.getTime();
  const windowMs = WINDOW_DAYS * DAY_MS;
  const fetched = (discovery.media?.data ?? []).filter(
    (post) => timeOf(post) != null,
  );
  const inWindow = fetched.filter((post) => now - timeOf(post)! <= windowMs);
  const qualifying = inWindow.filter(
    (post) => now - timeOf(post)! >= SETTLE_MS && post.like_count != null,
  );

  const followers = discovery.followers_count ?? fallbackFollowers ?? 0;
  if (followers <= 0) {
    return {
      status: 'not_enough_data',
      reason: 'no_followers',
      qualifyingPosts: qualifying.length,
    };
  }
  if (qualifying.length < MIN_POSTS) {
    return {
      status: 'not_enough_data',
      reason: 'too_few_posts',
      qualifyingPosts: qualifying.length,
    };
  }

  const likes = qualifying.map((post) => post.like_count ?? 0);
  const engagements = qualifying.map(
    (post) => (post.like_count ?? 0) + (post.comments_count ?? 0),
  );
  const reels = qualifying.filter(
    (post) => isReel(post) && viewsOf(post) != null,
  );
  const useViews = reels.length >= MIN_POSTS;
  const views = reels.map((post) => viewsOf(post)!);

  let intentRaw: number;
  if (useViews) {
    const totalViews = views.reduce((a, b) => a + b, 0);
    const reelComments = reels.reduce(
      (sum, post) => sum + (post.comments_count ?? 0),
      0,
    );
    intentRaw = totalViews > 0 ? (reelComments / totalViews) * 1000 : 0;
  } else {
    const totalLikes = likes.reduce((a, b) => a + b, 0);
    const totalComments = qualifying.reduce(
      (sum, post) => sum + (post.comments_count ?? 0),
      0,
    );
    intentRaw = totalLikes > 0 ? (totalComments / totalLikes) * 1000 : 0;
  }

  const medianEngagements = median(engagements);
  const consistency =
    medianEngagements > 0
      ? Math.min(quantile(engagements, 0.25) / medianEngagements, 1)
      : 0;

  // Graph returns at most 25 posts. If all of them fall inside the window, the
  // creator may have posted more than we can see: extrapolate from their span.
  let postsPer90Days = inWindow.length;
  if (inWindow.length === fetched.length && inWindow.length >= MIN_POSTS) {
    const oldest = Math.min(...inWindow.map((post) => timeOf(post)!));
    const spanMs = Math.max(now - oldest, DAY_MS);
    postsPer90Days = Math.max(
      inWindow.length,
      (inWindow.length / spanMs) * windowMs,
    );
  }
  const frequency = Math.min(postsPer90Days / FULL_FREQUENCY_POSTS, 1);

  return {
    status: 'ok',
    followers,
    tier: sizeTier(followers),
    qualifyingPosts: qualifying.length,
    reach: useViews
      ? { basis: 'views', raw: median(views) }
      : { basis: 'engagements', raw: medianEngagements },
    response: { raw: median(engagements.map((e) => e / followers)) },
    intent: { basis: useViews ? 'views' : 'likes', raw: intentRaw },
    reliability: {
      consistency,
      frequency,
      postsPer90Days,
      raw: 0.7 * consistency + 0.3 * frequency,
    },
    typicalViews: useViews ? median(views) : null,
    typicalLikes: median(likes),
  };
}

export type StrengthPart = {
  /** 0–100. */
  score: number;
  /** score × weight: what this part adds to Strength. */
  points: number;
};

export type StrengthScore = {
  strength: number;
  /** % of scored creators with a lower Strength. */
  strongerThan: number;
  reach: StrengthPart;
  response: StrengthPart;
  intent: StrengthPart;
  reliability: StrengthPart;
};

/** % of values strictly below `value`; `sorted` must be ascending. */
export function percentileRank(sorted: number[], value: number) {
  if (!sorted.length) return 0;
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] < value) lo = mid + 1;
    else hi = mid;
  }
  return (lo / sorted.length) * 100;
}

function groupSorted<T>(
  items: T[],
  key: (item: T) => string,
  value: (item: T) => number,
) {
  const groups = new Map<string, number[]>();
  for (const item of items) {
    const k = key(item);
    const list = groups.get(k) ?? [];
    list.push(value(item));
    groups.set(k, list);
  }
  for (const list of groups.values()) list.sort((a, b) => a - b);
  return groups;
}

const round1 = (n: number) => Math.round(n * 10) / 10;
const part = (score: number, weight: number): StrengthPart => ({
  score: round1(score),
  points: round1(score * weight),
});

/**
 * Score every creator that has enough data, ranking each against the others.
 * Creators with `not_enough_data` are left out of the result (and the ranks).
 */
export function scoreStrength<Id>(
  population: { id: Id; inputs: StrengthInputs }[],
): Map<Id, StrengthScore> {
  const scored = population.flatMap(({ id, inputs }) =>
    inputs.status === 'ok' ? [{ id, inputs }] : [],
  );
  const reach = groupSorted(
    scored,
    (s) => s.inputs.reach.basis,
    (s) => s.inputs.reach.raw,
  );
  const response = groupSorted(
    scored,
    (s) => s.inputs.tier,
    (s) => s.inputs.response.raw,
  );
  const intent = groupSorted(
    scored,
    (s) => s.inputs.intent.basis,
    (s) => s.inputs.intent.raw,
  );

  const W = STRENGTH_WEIGHTS;
  const rows = scored.map(({ id, inputs }) => {
    const reachScore = percentileRank(
      reach.get(inputs.reach.basis)!,
      inputs.reach.raw,
    );
    const responseScore = percentileRank(
      response.get(inputs.tier)!,
      inputs.response.raw,
    );
    const intentScore = percentileRank(
      intent.get(inputs.intent.basis)!,
      inputs.intent.raw,
    );
    const reliabilityScore = inputs.reliability.raw * 100;
    const strength = Math.round(
      W.reach * reachScore +
        W.response * responseScore +
        W.intent * intentScore +
        W.reliability * reliabilityScore,
    );
    return {
      id,
      strength,
      reach: part(reachScore, W.reach),
      response: part(responseScore, W.response),
      intent: part(intentScore, W.intent),
      reliability: part(reliabilityScore, W.reliability),
    };
  });

  const strengths = rows.map((r) => r.strength).sort((a, b) => a - b);
  return new Map(
    rows.map(({ id, ...rest }) => [
      id,
      {
        ...rest,
        strongerThan: Math.round(percentileRank(strengths, rest.strength)),
      },
    ]),
  );
}

/** What is stored in CreatorProspect.strengthBreakdown and sent to the app. */
export type StrengthBreakdown =
  | {
      version: 1;
      status: 'ok';
      strongerThan: number;
      qualifyingPosts: number;
      followers: number;
      tier: SizeTier;
      typicalViews: number | null;
      typicalLikes: number;
      reach: StrengthPart & { basis: 'views' | 'engagements'; raw: number };
      response: StrengthPart & { ratePct: number };
      intent: StrengthPart & { basis: 'views' | 'likes'; raw: number };
      reliability: StrengthPart & {
        consistency: number;
        postsPer90Days: number;
      };
    }
  | {
      version: 1;
      status: 'not_enough_data';
      reason: 'no_followers' | 'too_few_posts';
      qualifyingPosts: number;
    };

const round2 = (n: number) => Math.round(n * 100) / 100;

export function strengthBreakdown(
  inputs: StrengthInputs,
  score: StrengthScore | undefined,
): StrengthBreakdown {
  if (inputs.status !== 'ok' || !score) {
    return {
      version: 1,
      status: 'not_enough_data',
      reason: inputs.status === 'ok' ? 'too_few_posts' : inputs.reason,
      qualifyingPosts: inputs.qualifyingPosts,
    };
  }
  return {
    version: 1,
    status: 'ok',
    strongerThan: score.strongerThan,
    qualifyingPosts: inputs.qualifyingPosts,
    followers: inputs.followers,
    tier: inputs.tier,
    typicalViews:
      inputs.typicalViews == null ? null : Math.round(inputs.typicalViews),
    typicalLikes: Math.round(inputs.typicalLikes),
    reach: {
      ...score.reach,
      basis: inputs.reach.basis,
      raw: Math.round(inputs.reach.raw),
    },
    response: { ...score.response, ratePct: round2(inputs.response.raw * 100) },
    intent: {
      ...score.intent,
      basis: inputs.intent.basis,
      raw: round2(inputs.intent.raw),
    },
    reliability: {
      ...score.reliability,
      consistency: round2(inputs.reliability.consistency),
      postsPer90Days: Math.round(inputs.reliability.postsPer90Days),
    },
  };
}
