import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  asNumber,
  commissionBpsToPercent,
  percentToCommissionBps,
} from '../common/fees';
import { WorkspaceService } from '../organisation/workspace.service';
import { PrismaService } from '../prisma/prisma.service';
import type { CommissionStatus } from './dto/commission-revenue-query.dto';

export const GLOBAL_COMMISSION_SCOPE = 'global';

/**
 * The commission rate that applies to a new hire for this brand, in basis points.
 * Only the global rate exists today (no row = 0%). Brand-specific overrides would be
 * looked up here first; callers already pass the brand and snapshot whatever is returned.
 */
export async function applicableCommissionBps(
  db: Prisma.TransactionClient | PrismaService,
  // Reserved for brand-specific overrides; every brand uses the global rate today.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  brandId: string,
) {
  const setting = await db.commissionSetting.findUnique({
    where: { scope: GLOBAL_COMMISSION_SCOPE },
    select: { rateBps: true },
  });
  return setting?.rateBps ?? 0;
}

type SettingRow = {
  rateBps: number;
  updatedAt: Date;
  updatedBy: { id: string; name: string | null; email: string } | null;
} | null;

function presentSetting(row: SettingRow) {
  const rateBps = row?.rateBps ?? 0;
  return {
    scope: GLOBAL_COMMISSION_SCOPE,
    ratePercent: commissionBpsToPercent(rateBps),
    rateBps,
    /** Null until an admin first saves a rate (the rate is then 0%). */
    updatedAt: row?.updatedAt ?? null,
    updatedBy: row?.updatedBy ?? null,
  };
}

const SETTING_SELECT = {
  rateBps: true,
  updatedAt: true,
  updatedBy: { select: { id: true, name: true, email: true } },
} satisfies Prisma.CommissionSettingSelect;

export const REVENUE_PAGE_SIZE = 25;

/** Nigeria is UTC+1 all year, so a Lagos calendar day has fixed UTC bounds. */
const LAGOS_OFFSET = '+01:00';

function lagosDay(day: string) {
  const date = new Date(`${day}T00:00:00${LAGOS_OFFSET}`);
  // Rejects impossible days (2026-02-31) instead of letting them roll over.
  const roundTrip = Number.isNaN(date.getTime())
    ? null
    : new Date(date.getTime() + 60 * 60 * 1000).toISOString().slice(0, 10);
  if (roundTrip !== day) {
    throw new BadRequestException(`Invalid date: ${day}`);
  }
  return date;
}

/** createdAt bounds for [from, to] in Lagos days, `to` inclusive. */
function chargedRange(from?: string, to?: string) {
  if (!from && !to) return undefined;
  const gte = from ? lagosDay(from) : undefined;
  const lt = to
    ? new Date(lagosDay(to).getTime() + 24 * 60 * 60 * 1000)
    : undefined;
  if (gte && lt && gte >= lt) {
    throw new BadRequestException(
      'The start date must be on or before the end date.',
    );
  }
  return { ...(gte ? { gte } : {}), ...(lt ? { lt } : {}) };
}

const kobo = (value: Prisma.Decimal | null | undefined) =>
  Math.round((asNumber(value) ?? 0) * 100);
const naira = (value: number) => value / 100;

const CLASSIFICATION: Record<
  CommissionStatus,
  'pending' | 'earned' | 'reversed'
> = {
  PENDING: 'pending',
  SUCCEEDED: 'earned',
  REVERSED: 'reversed',
};

function metadataObject(value: Prisma.JsonValue): Prisma.JsonObject {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value
    : {};
}

@Injectable()
export class CommissionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly workspace: WorkspaceService,
  ) {}

  async getGlobal(actorUserId: string) {
    await this.workspace.requirePlatformAdmin(actorUserId);
    const row = await this.prisma.commissionSetting.findUnique({
      where: { scope: GLOBAL_COMMISSION_SCOPE },
      select: SETTING_SELECT,
    });
    return presentSetting(row);
  }

  /**
   * Sets the global rate for obligations created from now on. Existing obligations keep the
   * rate and amounts they were created with; nothing is recalculated.
   */
  async setGlobal(actorUserId: string, ratePercent: unknown) {
    await this.workspace.requirePlatformAdmin(actorUserId);
    const rateBps = percentToCommissionBps(ratePercent);
    if (rateBps == null) {
      throw new BadRequestException(
        'Commission must be a percentage from 0 to 100 with at most two decimal places.',
      );
    }
    const row = await this.prisma.$transaction(async (tx) => {
      const before = await tx.commissionSetting.findUnique({
        where: { scope: GLOBAL_COMMISSION_SCOPE },
      });
      const saved = await tx.commissionSetting.upsert({
        where: { scope: GLOBAL_COMMISSION_SCOPE },
        create: {
          scope: GLOBAL_COMMISSION_SCOPE,
          rateBps,
          updatedById: actorUserId,
        },
        update: { rateBps, updatedById: actorUserId },
        select: SETTING_SELECT,
      });
      await tx.auditEvent.create({
        data: {
          actorId: actorUserId,
          action: 'commission.rate.update',
          targetType: 'CommissionSetting',
          targetId: GLOBAL_COMMISSION_SCOPE,
          before: { rateBps: before?.rateBps ?? 0 },
          after: { rateBps },
        },
      });
      return saved;
    });
    return presentSetting(row);
  }

  /**
   * Woosh commission revenue, read only from the FEE ledger rows (never inferred from
   * PaymentObligation.platformFee). Totals cover every status; `status` and `page` only
   * affect the transaction history. The date range is the day the commission was charged
   * (the hire was accepted), in Lagos time.
   *
   *   pending              FEE rows PENDING: reserved from the brand, not yet earned
   *   earned               FEE rows SUCCEEDED: creator payout succeeded
   *   reversed             FEE rows REVERSED: refunded to the brand
   *   reversedAfterEarning REVERSED rows that had been earned before the refund
   *   totalEarned          earned + reversedAfterEarning (everything ever recognised)
   *   netEarned            totalEarned - reversedAfterEarning (revenue Woosh keeps)
   */
  async revenue(
    actorUserId: string,
    query: {
      from?: string;
      to?: string;
      status?: CommissionStatus;
      page?: number;
    },
  ) {
    await this.workspace.requirePlatformAdmin(actorUserId);
    const createdAt = chargedRange(query.from, query.to);
    const base: Prisma.LedgerTransactionWhereInput = {
      type: 'FEE',
      ...(createdAt ? { createdAt } : {}),
    };
    const history: Prisma.LedgerTransactionWhereInput = {
      ...base,
      ...(query.status ? { status: query.status } : {}),
    };
    const page = query.page ?? 1;

    const [byStatus, afterEarning, rows, total] = await Promise.all([
      this.prisma.ledgerTransaction.groupBy({
        by: ['currency', 'status'],
        where: base,
        _sum: { amount: true },
        _count: { _all: true },
      }),
      this.prisma.ledgerTransaction.groupBy({
        by: ['currency'],
        where: {
          ...base,
          status: 'REVERSED',
          metadata: { path: ['reversedAfterEarning'], equals: true },
        },
        _sum: { amount: true },
        _count: { _all: true },
      }),
      this.prisma.ledgerTransaction.findMany({
        where: history,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * REVENUE_PAGE_SIZE,
        take: REVENUE_PAGE_SIZE,
        include: {
          obligation: {
            include: {
              participant: {
                include: {
                  creator: { select: { displayName: true } },
                  campaign: {
                    select: {
                      id: true,
                      title: true,
                      brand: { select: { id: true, name: true } },
                    },
                  },
                },
              },
            },
          },
        },
      }),
      this.prisma.ledgerTransaction.count({ where: history }),
    ]);

    const currencies = new Set([
      ...byStatus.map((row) => row.currency),
      ...afterEarning.map((row) => row.currency),
    ]);
    if (!currencies.size) currencies.add('NGN');
    const totals = [...currencies].sort().map((currency) => {
      const sum = (status: CommissionStatus) =>
        kobo(
          byStatus.find(
            (row) => row.currency === currency && row.status === status,
          )?._sum.amount,
        );
      const count = (status: CommissionStatus) =>
        byStatus.find(
          (row) => row.currency === currency && row.status === status,
        )?._count._all ?? 0;
      const refundedAfterEarning = kobo(
        afterEarning.find((row) => row.currency === currency)?._sum.amount,
      );
      const earned = sum('SUCCEEDED');
      const totalEarned = earned + refundedAfterEarning;
      return {
        currency,
        pending: naira(sum('PENDING')),
        earned: naira(earned),
        reversed: naira(sum('REVERSED')),
        reversedAfterEarning: naira(refundedAfterEarning),
        totalEarned: naira(totalEarned),
        netEarned: naira(totalEarned - refundedAfterEarning),
        counts: {
          pending: count('PENDING'),
          earned: count('SUCCEEDED'),
          reversed: count('REVERSED'),
        },
      };
    });

    return {
      range: {
        from: query.from ?? null,
        to: query.to ?? null,
        timeZone: 'Africa/Lagos',
      },
      totals,
      transactions: rows.map((row) => {
        const meta = metadataObject(row.metadata);
        const participant = row.obligation?.participant;
        const status = row.status as CommissionStatus;
        return {
          id: row.id,
          status,
          classification: CLASSIFICATION[status] ?? 'pending',
          amount: asNumber(row.amount) ?? 0,
          currency: row.currency,
          rateBps:
            typeof meta.rateBps === 'number'
              ? meta.rateBps
              : (row.obligation?.platformFeeRateBps ?? null),
          creatorCompensation: asNumber(row.obligation?.grossAmount) ?? null,
          chargedAt: row.createdAt,
          settledAt: row.completedAt,
          note: row.failureReason,
          reversedAfterEarning: meta.reversedAfterEarning === true,
          obligation: row.obligation
            ? { id: row.obligation.id, status: row.obligation.status }
            : null,
          campaign: participant
            ? { id: participant.campaign.id, title: participant.campaign.title }
            : null,
          brand: participant?.campaign.brand ?? null,
          creator: participant
            ? { displayName: participant.creator.displayName }
            : null,
        };
      }),
      page,
      pageSize: REVENUE_PAGE_SIZE,
      total,
    };
  }
}
