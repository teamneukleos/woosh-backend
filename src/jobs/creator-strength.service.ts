import { Injectable, Logger } from '@nestjs/common';
import { Prisma, SocialChannel } from '@prisma/client';
import type { GraphDiscovery } from '../creator/instagram-graph-metrics';
import {
  scoreStrength,
  strengthBreakdown,
  strengthInputs,
  type StrengthInputs,
} from '../creator/strength-score';
import { PrismaService } from '../prisma/prisma.service';

const PAGE = 500;

export type CreatorStrengthResult = {
  creators: number;
  scored: number;
  notEnoughData: number;
  updated: number;
};

/**
 * Recomputes the Creator Strength Score for every Instagram creator with
 * stored post data. Reach, Response and Intent are ranks against everyone
 * else, so the whole population is scored in one pass; only rows whose
 * score or breakdown changed are written. Run daily.
 */
@Injectable()
export class CreatorStrengthService {
  private readonly logger = new Logger(CreatorStrengthService.name);

  constructor(private readonly prisma: PrismaService) {}

  async run(now = new Date()): Promise<CreatorStrengthResult> {
    type Row = {
      id: string;
      inputs: StrengthInputs;
      score: number | null;
      breakdown: string | null;
    };
    const rows: Row[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await this.prisma.creatorProspect.findMany({
        where: {
          channel: SocialChannel.INSTAGRAM,
          graphPayload: { not: Prisma.AnyNull },
        },
        orderBy: { id: 'asc' },
        take: PAGE,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        select: {
          id: true,
          followerEstimate: true,
          graphFetchedAt: true,
          updatedAt: true,
          graphPayload: true,
          strengthScore: true,
          strengthBreakdown: true,
        },
      });
      if (!page.length) break;
      for (const p of page) {
        rows.push({
          id: p.id,
          inputs: strengthInputs(
            p.graphPayload as GraphDiscovery,
            p.graphFetchedAt ?? p.updatedAt,
            p.followerEstimate,
          ),
          score: p.strengthScore,
          breakdown:
            p.strengthBreakdown == null
              ? null
              : JSON.stringify(p.strengthBreakdown),
        });
      }
      cursor = page[page.length - 1].id;
    }

    const scores = scoreStrength(rows);
    const changes: { id: string; score: number | null; breakdown: string }[] =
      [];
    for (const row of rows) {
      const score = scores.get(row.id);
      const breakdown = JSON.stringify(strengthBreakdown(row.inputs, score));
      const strength = score?.strength ?? null;
      // Postgres jsonb reorders keys, so compare parsed values.
      const same =
        row.score === strength &&
        row.breakdown != null &&
        sameJson(row.breakdown, breakdown);
      if (!same) changes.push({ id: row.id, score: strength, breakdown });
    }

    // One statement per few hundred rows: fast enough for the job's request.
    for (let i = 0; i < changes.length; i += PAGE) {
      const chunk = changes.slice(i, i + PAGE);
      const values = Prisma.join(
        chunk.map(
          (c) => Prisma.sql`(${c.id}, ${c.score}::int, ${c.breakdown}::jsonb)`,
        ),
      );
      await this.prisma.$executeRaw`
        UPDATE "CreatorProspect" AS p
        SET "strengthScore" = v.score,
            "strengthBreakdown" = v.breakdown,
            "strengthComputedAt" = ${now}
        FROM (VALUES ${values}) AS v(id, score, breakdown)
        WHERE p.id = v.id`;
    }

    const result: CreatorStrengthResult = {
      creators: rows.length,
      scored: scores.size,
      notEnoughData: rows.length - scores.size,
      updated: changes.length,
    };
    this.logger.log(`creator-strength ${JSON.stringify(result)}`);
    return result;
  }
}

function sameJson(a: string, b: string) {
  return canonical(JSON.parse(a)) === canonical(JSON.parse(b));
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map(
        (k) =>
          `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`,
      )
      .join(',')}}`;
  }
  return JSON.stringify(value);
}
