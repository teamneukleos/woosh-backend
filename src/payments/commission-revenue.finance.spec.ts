import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { testNotifications } from '../test-support/notifications';
import { SelectionService } from '../marketplace/selection.service';
import { WorkspaceService } from '../organisation/workspace.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  createApplication,
  createCreator,
  createFundedBrand,
  createTestPrisma,
  describeWithDb,
  resetDatabase,
} from '../test-support/finance-db';
import {
  commissionKey,
  earnCommission,
  reverseCommission,
} from './commission-ledger';
import { CommissionService, REVENUE_PAGE_SIZE } from './commission.service';
import { WalletService } from './wallet.service';

describeWithDb('Commission revenue reporting (real database)', () => {
  let prisma: PrismaService;
  let selection: SelectionService;
  let commission: CommissionService;
  let adminId: string;

  beforeAll(async () => {
    prisma = createTestPrisma();
    await prisma.$connect();
    const workspace = new WorkspaceService(prisma);
    const notifications = testNotifications(prisma);
    selection = new SelectionService(
      prisma,
      workspace,
      new WalletService(prisma, workspace, notifications),
      notifications,
    );
    commission = new CommissionService(prisma, workspace);
  });
  afterAll(() => prisma.$disconnect());
  beforeEach(async () => {
    await resetDatabase(prisma);
    const admin = await prisma.user.create({
      data: {
        email: `admin-${Date.now()}@test.woosh`,
        status: 'ACTIVE',
        emailVerified: new Date(),
        isPlatformAdmin: true,
      },
    });
    adminId = admin.id;
  });

  /** One accepted hire for a brand at the current rate; returns its obligation id. */
  async function hireAt(brandId: string, ownerId: string, rate: number) {
    const creator = await createCreator(prisma);
    const { application } = await createApplication(prisma, {
      brandId,
      creatorProfileId: creator.profile.id,
      rate,
    });
    await selection.accept(ownerId, application.id);
    const obligation = await prisma.paymentObligation.findFirstOrThrow({
      where: { participant: { creatorProfileId: creator.profile.id } },
    });
    return obligation.id;
  }

  /**
   * At 10%: one pending (30k), one earned (10k), one refunded before earning (20k) and one
   * refunded after it had been earned (20k). Classifications are driven through the same
   * ledger functions the payment lifecycle uses.
   */
  async function mixedLedger() {
    await commission.setGlobal(adminId, 10);
    const { owner, brand } = await createFundedBrand(prisma, 5_000_000);
    const earned = await hireAt(brand.id, owner.id, 100_000);
    const refunded = await hireAt(brand.id, owner.id, 200_000);
    const pending = await hireAt(brand.id, owner.id, 300_000);
    const refundedAfterEarning = await hireAt(brand.id, owner.id, 200_000);
    await earnCommission(prisma, earned);
    await reverseCommission(prisma, refunded, 'Dispute refunded to brand');
    await earnCommission(prisma, refundedAfterEarning);
    await reverseCommission(
      prisma,
      refundedAfterEarning,
      'Refunded after payout',
    );
    return { brand, earned, refunded, pending, refundedAfterEarning };
  }

  it('reports zero revenue in NGN when nothing has been charged', async () => {
    const result = await commission.revenue(adminId, {});
    expect(result.totals).toEqual([
      {
        currency: 'NGN',
        pending: 0,
        earned: 0,
        reversed: 0,
        reversedAfterEarning: 0,
        totalEarned: 0,
        netEarned: 0,
        counts: { pending: 0, earned: 0, reversed: 0 },
      },
    ]);
    expect(result.transactions).toEqual([]);
    expect(result.total).toBe(0);
  });

  it('classifies pending, earned and reversed commission from the ledger', async () => {
    await mixedLedger();

    const { totals } = await commission.revenue(adminId, {});

    expect(totals).toEqual([
      {
        currency: 'NGN',
        pending: 30_000,
        earned: 10_000,
        reversed: 40_000,
        reversedAfterEarning: 20_000,
        totalEarned: 30_000,
        netEarned: 10_000,
        counts: { pending: 1, earned: 1, reversed: 2 },
      },
    ]);
  });

  it('is calculated from commission ledger rows, never from payment obligations', async () => {
    const { pending } = await mixedLedger();
    // Obligations without a commission row (e.g. created before commission existed) and
    // edits to an obligation's stored fee do not create or change revenue.
    await prisma.paymentObligation.update({
      where: { id: pending },
      data: { platformFee: 999_999 },
    });
    await commission.setGlobal(adminId, 0);
    const { owner, brand } = await createFundedBrand(prisma, 1_000_000);
    await hireAt(brand.id, owner.id, 400_000);

    const { totals, total } = await commission.revenue(adminId, {});

    expect(totals[0]).toMatchObject({
      pending: 30_000,
      earned: 10_000,
      reversed: 40_000,
    });
    expect(total).toBe(4);
  });

  it('lists the transaction history with dates, statuses and context, filterable by status', async () => {
    const { brand, earned } = await mixedLedger();

    const all = await commission.revenue(adminId, {});
    const onlyEarned = await commission.revenue(adminId, {
      status: 'SUCCEEDED',
    });
    const onlyReversed = await commission.revenue(adminId, {
      status: 'REVERSED',
    });

    expect(all.total).toBe(4);
    expect(all.transactions.map((row) => row.classification).sort()).toEqual([
      'earned',
      'pending',
      'reversed',
      'reversed',
    ]);
    expect(onlyEarned.total).toBe(1);
    const [row] = onlyEarned.transactions;
    expect(row).toMatchObject({
      status: 'SUCCEEDED',
      classification: 'earned',
      amount: 10_000,
      currency: 'NGN',
      rateBps: 1_000,
      creatorCompensation: 100_000,
      reversedAfterEarning: false,
      obligation: { id: earned },
      brand: { id: brand.id, name: 'Test Brand' },
      creator: { displayName: 'Test Creator' },
      campaign: { title: 'Test brief' },
    });
    expect(row.chargedAt).toBeInstanceOf(Date);
    expect(row.settledAt).toBeInstanceOf(Date);
    expect(onlyReversed.total).toBe(2);
    expect(
      onlyReversed.transactions.filter((item) => item.reversedAfterEarning),
    ).toHaveLength(1);
    // Totals are not narrowed by the status filter.
    expect(onlyEarned.totals[0].pending).toBe(30_000);
  });

  it('filters by the Lagos calendar day the commission was charged', async () => {
    const { earned, pending, refunded } = await mixedLedger();
    const at = (obligationId: string, iso: string) =>
      prisma.ledgerTransaction.update({
        where: { idempotencyKey: commissionKey(obligationId) },
        data: { createdAt: new Date(iso) },
      });
    await at(earned, '2026-01-14T23:30:00Z'); // 15 Jan 00:30 in Lagos: inside
    await at(pending, '2026-01-15T22:59:00Z'); // 15 Jan 23:59 in Lagos: inside
    await at(refunded, '2026-01-15T23:30:00Z'); // 16 Jan 00:30 in Lagos: outside

    const day = await commission.revenue(adminId, {
      from: '2026-01-15',
      to: '2026-01-15',
    });
    const fromOnly = await commission.revenue(adminId, { from: '2026-01-16' });

    expect(day.total).toBe(2);
    expect(day.totals[0]).toMatchObject({
      earned: 10_000,
      pending: 30_000,
      reversed: 0,
    });
    expect(day.range).toEqual({
      from: '2026-01-15',
      to: '2026-01-15',
      timeZone: 'Africa/Lagos',
    });
    // 16 Jan onward: the refunded row plus the one still dated today.
    expect(fromOnly.total).toBe(2);
  });

  it('paginates the history', async () => {
    await prisma.ledgerTransaction.createMany({
      data: Array.from({ length: REVENUE_PAGE_SIZE + 2 }, (_, index) => ({
        type: 'FEE' as const,
        amount: 1_000,
        status: 'PENDING' as const,
        provider: 'woosh_ledger',
        idempotencyKey: `fee_test_${index}`,
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, index)),
      })),
    });

    const first = await commission.revenue(adminId, {});
    const second = await commission.revenue(adminId, { page: 2 });

    expect(first.transactions).toHaveLength(REVENUE_PAGE_SIZE);
    expect(second.transactions).toHaveLength(2);
    expect(first.total).toBe(REVENUE_PAGE_SIZE + 2);
    expect(first.totals[0].pending).toBe((REVENUE_PAGE_SIZE + 2) * 1_000);
    const ids = new Set(
      [...first.transactions, ...second.transactions].map((row) => row.id),
    );
    expect(ids.size).toBe(REVENUE_PAGE_SIZE + 2);
  });

  it('is admin-only and rejects invalid date ranges', async () => {
    const { owner } = await createFundedBrand(prisma, 0);
    const creator = await createCreator(prisma);
    for (const userId of [owner.id, creator.user.id]) {
      await expect(commission.revenue(userId, {})).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    }
    await expect(
      commission.revenue(adminId, { from: '2026-02-31' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      commission.revenue(adminId, { from: '2026-03-02', to: '2026-03-01' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
