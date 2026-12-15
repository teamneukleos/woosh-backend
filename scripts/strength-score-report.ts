import 'dotenv/config';
import { writeFileSync } from 'fs';
import { PrismaClient, SocialChannel } from '@prisma/client';
import type { GraphDiscovery } from '../src/creator/instagram-graph-metrics';
import {
  scoreStrength,
  strengthInputs,
  type StrengthInputs,
} from '../src/creator/strength-score';

/**
 * Read-only: compute the Creator Strength Score for every Instagram creator
 * with stored Graph data and compare it with the current engagement-rate
 * ranking. Writes nothing to the database.
 *
 *   npm run strength:report -- --out strength-report.csv
 */
async function main() {
  const outIdx = process.argv.indexOf('--out');
  const out = outIdx >= 0 ? process.argv[outIdx + 1] : 'strength-report.csv';
  const prisma = new PrismaClient();

  type Row = {
    id: string;
    handle: string;
    displayName: string | null;
    engagementRate: number | null;
    asOf: Date;
    inputs: StrengthInputs;
  };
  const rows: Row[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await prisma.creatorProspect.findMany({
      where: { channel: SocialChannel.INSTAGRAM, graphStatus: 'ok' },
      orderBy: { id: 'asc' },
      take: 500,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select: {
        id: true,
        handle: true,
        displayName: true,
        followerEstimate: true,
        engagementRate: true,
        graphFetchedAt: true,
        updatedAt: true,
        graphPayload: true,
      },
    });
    if (!page.length) break;
    for (const p of page) {
      const asOf = p.graphFetchedAt ?? p.updatedAt;
      rows.push({
        id: p.id,
        handle: p.handle,
        displayName: p.displayName,
        engagementRate:
          p.engagementRate == null ? null : Number(p.engagementRate),
        asOf,
        inputs: strengthInputs(
          (p.graphPayload ?? {}) as GraphDiscovery,
          asOf,
          p.followerEstimate,
        ),
      });
    }
    cursor = page[page.length - 1].id;
  }
  await prisma.$disconnect();

  const scores = scoreStrength(rows);
  const scored = rows.filter((r) => scores.has(r.id));

  // Ranks among scored creators: 1 = best.
  const rankBy = (value: (r: Row) => number) => {
    const sorted = [...scored].sort((a, b) => value(b) - value(a));
    return new Map(sorted.map((r, i) => [r.id, i + 1]));
  };
  const newRank = rankBy((r) => scores.get(r.id)!.strength);
  const oldRank = rankBy((r) => r.engagementRate ?? -1);

  const header = [
    'handle',
    'name',
    'followers',
    'size_tier',
    'qualifying_posts',
    'old_engagement_rate_pct',
    'old_rank',
    'strength',
    'new_rank',
    'stronger_than_pct',
    'reach_score',
    'reach_basis',
    'reach_raw',
    'response_score',
    'response_median_rate_pct',
    'intent_score',
    'intent_basis',
    'intent_comments_per_1k',
    'reliability_score',
    'consistency',
    'posts_per_90_days',
    'data_as_of',
    'not_scored_reason',
  ];
  const csv = (v: string | number | null | undefined) => {
    const s = v == null ? '' : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const r2 = (n: number) => Math.round(n * 100) / 100;
  const lines = [header.join(',')];
  const ordered = [...rows].sort(
    (a, b) => (newRank.get(a.id) ?? 1e9) - (newRank.get(b.id) ?? 1e9),
  );
  for (const r of ordered) {
    const s = scores.get(r.id);
    const i = r.inputs;
    const okIn = i.status === 'ok' ? i : null;
    lines.push(
      [
        r.handle,
        r.displayName,
        okIn?.followers,
        okIn?.tier,
        i.qualifyingPosts,
        r.engagementRate,
        oldRank.get(r.id),
        s?.strength,
        newRank.get(r.id),
        s?.strongerThan,
        s?.reach.score,
        okIn?.reach.basis,
        okIn && Math.round(okIn.reach.raw),
        s?.response.score,
        okIn && r2(okIn.response.raw * 100),
        s?.intent.score,
        okIn?.intent.basis,
        okIn && r2(okIn.intent.raw),
        s?.reliability.score,
        okIn && r2(okIn.reliability.consistency),
        okIn && Math.round(okIn.reliability.postsPer90Days),
        r.asOf.toISOString().slice(0, 10),
        i.status === 'ok' ? '' : i.reason,
      ]
        .map(csv)
        .join(','),
    );
  }
  writeFileSync(out, lines.join('\n') + '\n');

  // Summary
  const reasons = new Map<string, number>();
  for (const r of rows) {
    if (r.inputs.status !== 'ok') {
      reasons.set(r.inputs.reason, (reasons.get(r.inputs.reason) ?? 0) + 1);
    }
  }
  const strengths = scored
    .map((r) => scores.get(r.id)!.strength)
    .sort((a, b) => a - b);
  const pct = (q: number) =>
    strengths[Math.min(strengths.length - 1, Math.floor(q * strengths.length))];
  const n = scored.length;
  let d2 = 0;
  for (const r of scored) d2 += (newRank.get(r.id)! - oldRank.get(r.id)!) ** 2;
  const spearman = n > 1 ? 1 - (6 * d2) / (n * (n * n - 1)) : NaN;
  const basis = (k: 'reach' | 'intent') =>
    scored.filter(
      (r) => r.inputs.status === 'ok' && r.inputs[k].basis === 'views',
    ).length;

  console.log(`creators with Graph data: ${rows.length}`);
  console.log(`scored: ${n}`);
  for (const [reason, count] of reasons) {
    console.log(`not enough data (${reason}): ${count}`);
  }
  console.log(`reach from reel views: ${basis('reach')} / ${n}`);
  console.log(
    `strength p10/p25/p50/p75/p90: ${[0.1, 0.25, 0.5, 0.75, 0.9].map(pct).join(' / ')}`,
  );
  console.log(
    `rank agreement with old engagement rate (Spearman): ${spearman.toFixed(2)}`,
  );
  const show = (title: string, list: Row[]) => {
    console.log(`\n${title}`);
    for (const r of list) {
      const s = scores.get(r.id)!;
      const i = r.inputs as Extract<StrengthInputs, { status: 'ok' }>;
      console.log(
        `  @${r.handle.padEnd(28)} strength ${String(s.strength).padStart(3)} (new #${newRank.get(r.id)}, old #${oldRank.get(r.id)})  followers ${i.followers}  ER ${r.engagementRate ?? '-'}%`,
      );
    }
  };
  const byNew = [...scored].sort(
    (a, b) => newRank.get(a.id)! - newRank.get(b.id)!,
  );
  const byOld = [...scored].sort(
    (a, b) => oldRank.get(a.id)! - oldRank.get(b.id)!,
  );
  show('Top 20 by Strength', byNew.slice(0, 20));
  show('Top 20 by old engagement rate', byOld.slice(0, 20));
  console.log(`\nWrote ${out}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
