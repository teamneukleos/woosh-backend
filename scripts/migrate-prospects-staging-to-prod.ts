import 'dotenv/config';
import {
  Prisma,
  PrismaClient,
  ProspectStatus,
  SocialChannel,
} from '@prisma/client';
import { normalizeHandle } from '../src/creator/handle';

const BATCH = Math.min(Math.max(Number(process.env.MIGRATE_BATCH ?? '100'), 1), 500);

function requireUrl(name: string) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Set ${name} (do not commit it).`);
  return value;
}

function dbHost(url: string) {
  return new URL(url).hostname;
}

function describeUrl(url: string) {
  const parsed = new URL(url);
  return {
    user: decodeURIComponent(parsed.username),
    host: parsed.hostname,
    port: parsed.port || '5432',
    database: parsed.pathname.replace(/^\//, '') || '(none)',
    passwordLength: decodeURIComponent(parsed.password).length,
    sslmode: parsed.searchParams.get('sslmode'),
  };
}

function client(url: string) {
  return new PrismaClient({ datasourceUrl: url });
}

function prospectData(row: {
  channel: SocialChannel;
  handle: string;
  displayName: string | null;
  locationCountry: string | null;
  locationCity: string | null;
  categories: string[];
  followerEstimate: number | null;
  contactEmail: string | null;
  contactPhone: string | null;
  graphStatus: string | null;
  graphFetchedAt: Date | null;
  graphPayload: Prisma.JsonValue | null;
  avatarUrl: string | null;
  biography: string | null;
  website: string | null;
  mediaCount: number | null;
  engagementRate: Prisma.Decimal | null;
  averageLikes: number | null;
  averageComments: number | null;
  averageViews: number | null;
  metricSampleSize: number | null;
}) {
  return {
    channel: row.channel,
    handle: normalizeHandle(row.handle),
    displayName: row.displayName,
    locationCountry: row.locationCountry,
    locationCity: row.locationCity,
    categories: row.categories,
    followerEstimate: row.followerEstimate,
    contactPhone: row.contactPhone,
    status: ProspectStatus.UNCLAIMED,
    graphStatus: row.graphStatus,
    graphFetchedAt: row.graphFetchedAt,
    graphPayload:
      row.graphPayload === null
        ? Prisma.JsonNull
        : (row.graphPayload as Prisma.InputJsonValue),
    avatarUrl: row.avatarUrl,
    biography: row.biography,
    website: row.website,
    mediaCount: row.mediaCount,
    engagementRate: row.engagementRate ?? undefined,
    averageLikes: row.averageLikes,
    averageComments: row.averageComments,
    averageViews: row.averageViews,
    metricSampleSize: row.metricSampleSize,
  };
}

async function main() {
  const apply = process.argv.includes('--apply');
  const stagingUrl = requireUrl('STAGING_DATABASE_URL');
  const prodUrl = requireUrl('PRODUCTION_DATABASE_URL');
  if (stagingUrl === prodUrl) {
    throw new Error('STAGING_DATABASE_URL and PRODUCTION_DATABASE_URL are the same.');
  }
  const stagingHost = dbHost(stagingUrl);
  const prodHost = dbHost(prodUrl);
  if (
    ['localhost', '127.0.0.1', '::1'].includes(prodHost) &&
    !process.argv.includes('--allow-local-prod')
  ) {
    throw new Error(
      `PRODUCTION_DATABASE_URL host is ${prodHost}. Pass --allow-local-prod only for a throwaway local target.`,
    );
  }

  const staging = client(stagingUrl);
  const prod = client(prodUrl);

  try {
    const where = {
      status: ProspectStatus.UNCLAIMED,
      graphStatus: 'ok',
    } as const;

    const total = await staging.creatorProspect.count({ where });
    console.log(
      JSON.stringify(
        {
          mode: apply ? 'apply' : 'dry-run',
          stagingHost,
          prod: describeUrl(prodUrl),
          matching: total,
          filter: 'UNCLAIMED + graphStatus=ok',
          batch: BATCH,
        },
        null,
        2,
      ),
    );

    let created = 0;
    let updated = 0;
    let emailsFilled = 0;
    let skippedEmptyHandle = 0;
    let offset = 0;

    while (offset < total) {
      const rows = await staging.creatorProspect.findMany({
        where,
        orderBy: { createdAt: 'asc' },
        skip: offset,
        take: BATCH,
        select: {
          channel: true,
          handle: true,
          displayName: true,
          locationCountry: true,
          locationCity: true,
          categories: true,
          followerEstimate: true,
          contactEmail: true,
          contactPhone: true,
          graphStatus: true,
          graphFetchedAt: true,
          graphPayload: true,
          avatarUrl: true,
          biography: true,
          website: true,
          mediaCount: true,
          engagementRate: true,
          averageLikes: true,
          averageComments: true,
          averageViews: true,
          metricSampleSize: true,
        },
      });
      if (!rows.length) break;

      for (const row of rows) {
        const handle = normalizeHandle(row.handle);
        if (!handle) {
          skippedEmptyHandle += 1;
          continue;
        }
        const data = prospectData({ ...row, handle });
        const existing = await prod.creatorProspect.findUnique({
          where: { channel_handle: { channel: row.channel, handle } },
          select: { id: true, contactEmail: true },
        });
        const nextEmail = existing?.contactEmail || row.contactEmail || null;
        if (row.contactEmail && !existing?.contactEmail) emailsFilled += 1;

        if (!apply) {
          if (existing) updated += 1;
          else created += 1;
          continue;
        }

        if (!existing) {
          await prod.creatorProspect.create({
            data: { ...data, contactEmail: nextEmail },
          });
          created += 1;
        } else {
          await prod.creatorProspect.update({
            where: { id: existing.id },
            data: {
              ...data,
              contactEmail: nextEmail,
            },
          });
          updated += 1;
        }
      }

      offset += rows.length;
      console.log(
        JSON.stringify({
          progress: `${Math.min(offset, total)}/${total}`,
          created,
          updated,
          emailsFilled,
        }),
      );
    }

    console.log(
      JSON.stringify(
        {
          done: true,
          mode: apply ? 'apply' : 'dry-run',
          created,
          updated,
          emailsFilled,
          skippedEmptyHandle,
          note: apply
            ? 'Prod upsert complete. Spot-check /app/creators.'
            : 'No writes. Re-run with --apply to copy into production.',
        },
        null,
        2,
      ),
    );
  } finally {
    await Promise.all([staging.$disconnect(), prod.$disconnect()]);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
