#!/usr/bin/env node
/**
 * Creates the "Woosh Product Health" dashboard in PostHog.
 *
 *   node --env-file=.env scripts/posthog-dashboard.mjs            # create
 *   node --env-file=.env scripts/posthog-dashboard.mjs --replace  # delete the old one first
 *
 * Needs in .env (never commit these):
 *   POSTHOG_PERSONAL_API_KEY  PostHog > Settings > Personal API keys
 *                             scopes: project:read, dashboard:write, insight:write
 *   POSTHOG_PROJECT_ID        the number in your PostHog URL: /project/<id>/...
 *   POSTHOG_APP_HOST          optional, default https://us.posthog.com (EU: https://eu.posthog.com)
 */

const DASHBOARD_NAME = 'Woosh Product Health';

const key = process.env.POSTHOG_PERSONAL_API_KEY?.trim();
const projectId = process.env.POSTHOG_PROJECT_ID?.trim();
const host = (process.env.POSTHOG_APP_HOST?.trim() || 'https://us.posthog.com').replace(/\/$/, '');
const replace = process.argv.includes('--replace');

if (!key || !projectId) {
  console.error('Set POSTHOG_PERSONAL_API_KEY and POSTHOG_PROJECT_ID in .env first.');
  process.exit(1);
}

const base = `${host}/api/projects/${projectId}`;

async function api(method, path, body) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status}: ${text.slice(0, 600)}`);
  return text ? JSON.parse(text) : null;
}

// ── query helpers ────────────────────────────────────────────────────────────
const ev = (event, extra = {}) => ({ kind: 'EventsNode', event, name: event, ...extra });
const prop = (key, value, operator = 'exact') => ({ key, value, operator, type: 'event' });
const last = (days) => ({ date_from: `-${days}d` });
const viz = (source) => ({ kind: 'InsightVizNode', source });

const trends = ({ series, interval = 'week', days = 90, breakdown, display, formula }) =>
  viz({
    kind: 'TrendsQuery',
    series,
    interval,
    dateRange: last(days),
    ...(breakdown ? { breakdownFilter: breakdown } : {}),
    trendsFilter: {
      ...(display ? { display } : {}),
      ...(formula ? { formula } : {}),
    },
  });

const funnel = ({ steps, days = 90, windowDays = 14 }) =>
  viz({
    kind: 'FunnelsQuery',
    series: steps,
    dateRange: last(days),
    funnelsFilter: {
      funnelVizType: 'steps',
      funnelWindowInterval: windowDays,
      funnelWindowIntervalUnit: 'day',
    },
  });

const BRAND_SEATS = prop('account_type', ['brand', 'agency']);
const CREATOR_SEAT = prop('account_type', ['creator']);

// ── insights, grouped by area (the name prefix keeps them ordered) ───────────
const INSIGHTS = [
  // Acquisition
  {
    name: 'Acquisition · Signups by source',
    description: 'New accounts per week by first UTM source (people without UTMs show as none).',
    query: trends({
      series: [ev('user_signed_up')],
      breakdown: { breakdown: '$initial_utm_source', breakdown_type: 'person' },
      display: 'ActionsBar',
    }),
  },
  {
    name: 'Acquisition · Signups by account type',
    description: 'Creator vs brand vs agency vs invited team member.',
    query: trends({
      series: [ev('user_signed_up')],
      breakdown: { breakdown: 'account_type', breakdown_type: 'event' },
      display: 'ActionsBar',
    }),
  },
  {
    name: 'Acquisition · Brand activation funnel',
    description: 'Brand/agency signup → verified → first brief → published → first hire (30-day window).',
    query: funnel({
      windowDays: 30,
      steps: [
        ev('user_signed_up', { properties: [BRAND_SEATS] }),
        ev('email_verified'),
        ev('brief_created'),
        ev('brief_published'),
        ev('creator_hired'),
      ],
    }),
  },
  {
    name: 'Acquisition · Creator activation funnel',
    description: 'Creator signup → verified → profile live → first application → hired → paid (60-day window).',
    query: funnel({
      windowDays: 60,
      steps: [
        ev('user_signed_up', { properties: [CREATOR_SEAT] }),
        ev('email_verified'),
        ev('creator_profile_published'),
        ev('brief_application_submitted'),
        ev('creator_hired_received'),
        ev('payout_completed'),
      ],
    }),
  },

  // Engagement
  {
    name: 'Engagement · Active users (DAU / WAU)',
    description: 'Unique people with a pageview per day and per rolling week.',
    query: trends({
      interval: 'day',
      days: 60,
      series: [ev('$pageview', { math: 'dau' }), ev('$pageview', { math: 'weekly_active' })],
    }),
  },
  {
    name: 'Engagement · Stickiness (DAU ÷ WAU %)',
    description: 'Share of weekly actives who come back on a given day. Higher = habit.',
    query: trends({
      interval: 'day',
      days: 60,
      series: [ev('$pageview', { math: 'dau' }), ev('$pageview', { math: 'weekly_active' })],
      formula: 'A / B * 100',
    }),
  },
  {
    name: 'Engagement · Core marketplace actions',
    description: 'Weekly volume of the actions that make the marketplace work.',
    query: trends({
      series: [
        ev('brief_published'),
        ev('brief_application_submitted'),
        ev('creator_hired'),
        ev('deliverable_submitted'),
        ev('deliverable_approved'),
        ev('message_sent'),
      ],
    }),
  },

  // Retention
  {
    name: 'Retention · Weekly retention by account type',
    description: 'Of people who signed up in a week, how many came back in following weeks.',
    query: viz({
      kind: 'RetentionQuery',
      dateRange: last(90),
      breakdownFilter: { breakdown: 'account_type', breakdown_type: 'person' },
      retentionFilter: {
        targetEntity: { id: 'user_signed_up', name: 'user_signed_up', type: 'events' },
        returningEntity: { id: '$pageview', name: '$pageview', type: 'events' },
        retentionType: 'retention_first_time',
        period: 'Week',
        totalIntervals: 9,
      },
    }),
  },

  // Experience
  {
    name: 'Experience · Rage clicks by page',
    description: 'Pages where people click repeatedly in frustration. Open replays from here.',
    query: trends({
      days: 30,
      interval: 'day',
      series: [ev('$rageclick')],
      breakdown: { breakdown: '$pathname', breakdown_type: 'event' },
      display: 'ActionsBarValue',
    }),
  },
  {
    name: 'Experience · Wallet top-up completion',
    description: 'Paystack checkout started → wallet actually funded.',
    query: funnel({ windowDays: 1, steps: [ev('wallet_topup_started'), ev('wallet_funded')] }),
  },

  // Quality
  {
    name: 'Quality · Errors (frontend + backend)',
    description: 'Exceptions per day. source = backend for server errors, empty for browser errors.',
    query: trends({
      interval: 'day',
      days: 30,
      series: [ev('$exception')],
      breakdown: { breakdown: 'source', breakdown_type: 'event' },
    }),
  },
  {
    name: 'Quality · Page speed (p75 LCP, ms)',
    description: 'Largest Contentful Paint, 75th percentile. Under 2500 ms is good.',
    query: trends({
      interval: 'day',
      days: 30,
      series: [ev('$web_vitals', { math: 'p75', math_property: '$web_vitals_LCP_value' })],
    }),
  },
  {
    name: 'Quality · Payout failure rate %',
    description: '(failed + reversed) ÷ initiated payouts.',
    query: trends({
      series: [ev('payout_failed'), ev('payout_reversed'), ev('payout_initiated')],
      formula: '(A + B) / C * 100',
    }),
  },
  {
    name: 'Quality · Disputes by category',
    description: 'Disputes opened per week, by category.',
    query: trends({
      series: [ev('dispute_opened')],
      breakdown: { breakdown: 'category', breakdown_type: 'event' },
      display: 'ActionsBar',
    }),
  },
  {
    name: 'Quality · Median hours to resolve a dispute',
    description: 'From dispute opened to admin resolution.',
    query: trends({
      series: [ev('dispute_resolved', { math: 'median', math_property: 'hours_to_resolve' })],
    }),
  },

  // Revenue
  {
    name: 'Revenue · Money in (wallet funding, NGN)',
    description: 'Sum of confirmed wallet top-ups per week.',
    query: trends({
      series: [ev('wallet_funded', { math: 'sum', math_property: 'amount', properties: [prop('mode', ['paystack'])] })],
      display: 'ActionsBar',
    }),
  },
  {
    name: 'Revenue · Paid to creators (net, NGN)',
    description: 'Sum of completed creator payouts per week.',
    query: trends({
      series: [ev('payout_completed', { math: 'sum', math_property: 'net_amount' })],
      display: 'ActionsBar',
    }),
  },
];

// ── run ──────────────────────────────────────────────────────────────────────
const existing = await api('GET', `/dashboards/?search=${encodeURIComponent(DASHBOARD_NAME)}`);
const match = (existing?.results ?? []).filter((d) => d.name === DASHBOARD_NAME && !d.deleted);
if (match.length && !replace) {
  console.error(`"${DASHBOARD_NAME}" already exists (id ${match[0].id}). Re-run with --replace to rebuild it.`);
  process.exit(1);
}
for (const old of match) {
  await api('PATCH', `/dashboards/${old.id}/`, { deleted: true, delete_insights: true });
  console.log(`Deleted old dashboard ${old.id}`);
}

const dashboard = await api('POST', '/dashboards/', {
  name: DASHBOARD_NAME,
  description: 'Acquisition, engagement, retention, experience, quality and revenue for Woosh.',
  pinned: true,
});
console.log(`Created dashboard ${dashboard.id}`);

let failed = 0;
for (const insight of INSIGHTS) {
  try {
    await api('POST', '/insights/', { ...insight, dashboards: [dashboard.id], saved: true });
    console.log(`  ✓ ${insight.name}`);
  } catch (error) {
    failed += 1;
    console.error(`  ✗ ${insight.name}\n    ${error.message}`);
  }
}

console.log(`\n${INSIGHTS.length - failed}/${INSIGHTS.length} insights added.`);
console.log(`Open: ${host}/project/${projectId}/dashboard/${dashboard.id}`);
process.exit(failed ? 1 : 0);
