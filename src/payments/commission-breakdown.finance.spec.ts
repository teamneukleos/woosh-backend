import { ConflictException } from '@nestjs/common';

jest.mock('@nestjs/schedule', () => ({
  Cron: () => () => undefined,
  CronExpression: { EVERY_MINUTE: '* * * * *' },
}));

import { CampaignAccessService } from '../campaign/access.service';
import { CampaignsService } from '../campaign/campaigns.service';
import { BriefsService } from '../marketplace/briefs.service';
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
  walletBalance,
} from '../test-support/finance-db';
import {
  RecordingMail,
  testNotifications,
} from '../test-support/notifications';
import { CommissionService } from './commission.service';
import { PayoutService } from './payout.service';
import { WalletService } from './wallet.service';

/** Every key anywhere in a JSON-like value. */
function allKeys(value: unknown, keys = new Set<string>()) {
  if (Array.isArray(value)) value.forEach((item) => allKeys(item, keys));
  else if (value && typeof value === 'object' && !(value instanceof Date)) {
    for (const [key, inner] of Object.entries(value)) {
      keys.add(key);
      allKeys(inner, keys);
    }
  }
  return keys;
}

const COMMISSION_KEYS = [
  'brandPayment',
  'brandBreakdown',
  'commissionRateBps',
  'commission',
  'platformFee',
  'platformFeeRateBps',
];

describeWithDb('Brand payment breakdowns (real database)', () => {
  let prisma: PrismaService;
  let selection: SelectionService;
  let briefs: BriefsService;
  let campaigns: CampaignsService;
  let payouts: PayoutService;
  let commission: CommissionService;

  beforeAll(async () => {
    prisma = createTestPrisma();
    await prisma.$connect();
    const workspace = new WorkspaceService(prisma);
    const mail = new RecordingMail();
    const notifications = testNotifications(prisma, mail);
    selection = new SelectionService(
      prisma,
      workspace,
      new WalletService(prisma, workspace, notifications),
      notifications,
    );
    briefs = new BriefsService(prisma, workspace, mail, notifications);
    campaigns = new CampaignsService(
      prisma,
      workspace,
      new CampaignAccessService(prisma, workspace),
    );
    payouts = new PayoutService(prisma, workspace, notifications);
    commission = new CommissionService(prisma, workspace);
  });
  afterAll(() => prisma.$disconnect());
  beforeEach(() => resetDatabase(prisma));

  async function setRate(percent: number) {
    const admin = await prisma.user.create({
      data: {
        email: `admin-${Date.now()}-${Math.random()}@test.woosh`,
        status: 'ACTIVE',
        emailVerified: new Date(),
        isPlatformAdmin: true,
      },
    });
    await commission.setGlobal(admin.id, percent);
  }

  it('quotes before accept, then shows exactly what accept reserved', async () => {
    await setRate(10);
    const { owner, brand } = await createFundedBrand(prisma, 1_000_000);
    const creator = await createCreator(prisma);
    const { brief, application } = await createApplication(prisma, {
      brandId: brand.id,
      creatorProfileId: creator.profile.id,
      rate: 100_000,
    });

    const before = await briefs.get(owner.id, brief.id);
    expect(before.commissionRateBps).toBe(1_000);
    expect(before.applications[0].brandPayment).toEqual({
      basis: 'quote',
      currency: 'NGN',
      creatorCompensation: 100_000,
      commission: 10_000,
      commissionRateBps: 1_000,
      total: 110_000,
      compensationBasis: 'brief_rate',
      awaitingAgreement: false,
    });

    const accepted = await selection.accept(owner.id, application.id);

    // The quoted total is what the wallet was debited and the reservation recorded.
    expect(accepted.brandTotal).toBe(110_000);
    expect(await walletBalance(prisma, brand.id)).toBe(1_000_000 - 110_000);
    const commit = await prisma.ledgerTransaction.findFirstOrThrow({
      where: { type: 'ADJUSTMENT' },
    });
    expect(Number(commit.amount)).toBe(110_000);

    // A later rate change does not alter what the brand sees for this hire.
    await setRate(20);
    const after = await briefs.get(owner.id, brief.id);
    expect(after.commissionRateBps).toBe(2_000);
    expect(after.applications[0].brandPayment).toEqual({
      basis: 'reserved',
      currency: 'NGN',
      creatorCompensation: 100_000,
      commission: 10_000,
      commissionRateBps: 1_000,
      total: 110_000,
    });

    const [payment] = await payouts.listBrandPayments(brand.id);
    expect(payment.brandBreakdown).toEqual(after.applications[0].brandPayment);

    const campaign = await campaigns.get(owner.id, accepted.campaignId);
    expect(campaign.participants[0]).toMatchObject({
      brandPayment: after.applications[0].brandPayment,
    });
  });

  it('quotes 0% as 0% with a total equal to the compensation', async () => {
    const { owner, brand } = await createFundedBrand(prisma, 0);
    const creator = await createCreator(prisma);
    const { brief } = await createApplication(prisma, {
      brandId: brand.id,
      creatorProfileId: creator.profile.id,
      rate: 250_000,
    });

    const view = await briefs.get(owner.id, brief.id);

    expect(view.commissionRateBps).toBe(0);
    expect(view.applications[0].brandPayment).toMatchObject({
      creatorCompensation: 250_000,
      commission: 0,
      commissionRateBps: 0,
      total: 250_000,
    });
  });

  it('follows the accept rule: agreed offers win, pending offers are flagged', async () => {
    await setRate(10);
    const { owner, brand } = await createFundedBrand(prisma, 0);
    const creator = await createCreator(prisma);
    const { brief, application } = await createApplication(prisma, {
      brandId: brand.id,
      creatorProfileId: creator.profile.id,
      rate: 100_000,
    });
    await prisma.offer.create({
      data: {
        applicationId: application.id,
        amount: 150_000,
        status: 'OPEN',
        createdById: owner.id,
      },
    });

    const pending = await briefs.get(owner.id, brief.id);
    expect(pending.applications[0].brandPayment).toMatchObject({
      creatorCompensation: 150_000,
      total: 165_000,
      compensationBasis: 'pending_offer',
      awaitingAgreement: true,
    });

    await prisma.offer.updateMany({ data: { status: 'AGREED' } });
    const agreed = await briefs.get(owner.id, brief.id);
    expect(agreed.applications[0].brandPayment).toMatchObject({
      total: 165_000,
      compensationBasis: 'agreed_offer',
      awaitingAgreement: false,
    });
  });

  it('never sends brand pricing to the creator', async () => {
    await setRate(10);
    const { owner, brand } = await createFundedBrand(prisma, 1_000_000);
    const creator = await createCreator(prisma);
    const { brief, application } = await createApplication(prisma, {
      brandId: brand.id,
      creatorProfileId: creator.profile.id,
      rate: 100_000,
    });
    const before = await briefs.get(creator.user.id, brief.id);
    const accepted = await selection.accept(owner.id, application.id);
    const after = await briefs.get(creator.user.id, brief.id);
    const campaign = await campaigns.get(creator.user.id, accepted.campaignId);
    const earnings = await payouts.listCreatorEarnings(creator.profile.id);

    for (const view of [before, after, campaign, earnings]) {
      const keys = allKeys(view);
      for (const key of COMMISSION_KEYS) expect(keys.has(key)).toBe(false);
      expect(JSON.stringify(view)).not.toContain('110000');
    }
    expect(campaign.participants[0].agreedRate).toBe(100_000);
    expect(earnings[0].netAmount).toBe(100_000);
  });

  describe('accept only reserves the amount the brand confirmed', () => {
    async function quotedHire() {
      await setRate(10);
      const { owner, brand } = await createFundedBrand(prisma, 1_000_000);
      const creator = await createCreator(prisma);
      const { brief, application } = await createApplication(prisma, {
        brandId: brand.id,
        creatorProfileId: creator.profile.id,
        rate: 100_000,
      });
      const view = await briefs.get(owner.id, brief.id);
      const quote = view.applications[0].brandPayment!;
      return { owner, brand, brief, application, quote };
    }

    async function nothingReserved(brandId: string, applicationId: string) {
      expect(await walletBalance(prisma, brandId)).toBe(1_000_000);
      expect(await prisma.paymentObligation.count()).toBe(0);
      expect(await prisma.campaign.count()).toBe(0);
      expect(await prisma.ledgerTransaction.count()).toBe(0);
      expect(
        (
          await prisma.application.findUniqueOrThrow({
            where: { id: applicationId },
          })
        ).status,
      ).toBe('APPLIED');
    }

    it('refuses when the rate changed after the brand saw the total', async () => {
      const { owner, brand, brief, application, quote } = await quotedHire();
      await setRate(20);

      await expect(
        selection.accept(owner.id, application.id, {
          expectedTotal: quote.total,
          expectedCommissionRateBps: quote.commissionRateBps,
        }),
      ).rejects.toBeInstanceOf(ConflictException);
      await expect(
        selection.accept(owner.id, application.id, {
          expectedTotal: quote.total,
          expectedCommissionRateBps: quote.commissionRateBps,
        }),
      ).rejects.toThrow(
        'Accepting now reserves ₦120,000 (₦100,000 creator compensation + ₦20,000 Woosh platform fee at 20%)',
      );
      await nothingReserved(brand.id, application.id);

      // Re-reviewing shows the new total, and accepting that reserves exactly it.
      const fresh = (await briefs.get(owner.id, brief.id)).applications[0]
        .brandPayment!;
      expect(fresh.total).toBe(120_000);
      const accepted = await selection.accept(owner.id, application.id, {
        expectedTotal: fresh.total,
        expectedCommissionRateBps: fresh.commissionRateBps,
      });
      expect(accepted.brandTotal).toBe(120_000);
      expect(await walletBalance(prisma, brand.id)).toBe(880_000);
    });

    it('refuses when the compensation changed after the brand saw the total', async () => {
      const { owner, brand, application, quote } = await quotedHire();
      await prisma.offer.create({
        data: {
          applicationId: application.id,
          amount: 150_000,
          status: 'AGREED',
          createdById: owner.id,
        },
      });

      await expect(
        selection.accept(owner.id, application.id, {
          expectedTotal: quote.total,
          expectedCommissionRateBps: quote.commissionRateBps,
        }),
      ).rejects.toMatchObject({ status: 409 });
      await nothingReserved(brand.id, application.id);
    });

    it('reserves exactly the confirmed amount when nothing changed', async () => {
      const { owner, brand, application, quote } = await quotedHire();

      const accepted = await selection.accept(owner.id, application.id, {
        expectedTotal: quote.total,
        expectedCommissionRateBps: quote.commissionRateBps,
      });

      expect(accepted.brandTotal).toBe(quote.total);
      expect(await walletBalance(prisma, brand.id)).toBe(
        1_000_000 - quote.total,
      );
    });
  });

  describe('applicants list and fee policy', () => {
    it('quotes each applicant on the brand applicants list with the accept rule', async () => {
      await setRate(15);
      const { owner, brand } = await createFundedBrand(prisma, 0);
      const fixed = await createCreator(prisma);
      const negotiating = await createCreator(prisma);
      // Campaign budget (brief rate) is not the basis once a compensation is agreed.
      const { application: fixedApp } = await createApplication(prisma, {
        brandId: brand.id,
        creatorProfileId: fixed.profile.id,
        rate: 500_000,
      });
      await prisma.offer.create({
        data: {
          applicationId: fixedApp.id,
          amount: 300_000,
          status: 'AGREED',
          createdById: owner.id,
        },
      });
      const { application: openApp } = await createApplication(prisma, {
        brandId: brand.id,
        creatorProfileId: negotiating.profile.id,
        rate: 500_000,
      });
      await prisma.offer.create({
        data: {
          applicationId: openApp.id,
          amount: 200_000,
          status: 'COUNTERED',
          createdById: owner.id,
        },
      });

      const rows = await briefs.listActiveApplications(owner.id, brand.id);
      const byId = new Map(rows.map((row) => [row.id, row]));

      expect(byId.get(fixedApp.id)!.brandPayment).toEqual({
        basis: 'quote',
        currency: 'NGN',
        creatorCompensation: 300_000,
        commission: 45_000,
        commissionRateBps: 1_500,
        total: 345_000,
        compensationBasis: 'agreed_offer',
        awaitingAgreement: false,
      });
      expect(byId.get(openApp.id)!.brandPayment).toMatchObject({
        compensationBasis: 'pending_offer',
        awaitingAgreement: true,
      });
      expect(allKeys(rows).has('rateAmount')).toBe(false);
    });

    it('tells brand members and admins the current rate, and refuses creators', async () => {
      await setRate(12.5);
      const { owner } = await createFundedBrand(prisma, 0);
      const creator = await createCreator(prisma);

      expect(await briefs.commissionPolicy(owner.id)).toEqual({
        commissionRateBps: 1_250,
      });
      await expect(
        briefs.commissionPolicy(creator.user.id),
      ).rejects.toMatchObject({ status: 403 });
    });
  });
});
