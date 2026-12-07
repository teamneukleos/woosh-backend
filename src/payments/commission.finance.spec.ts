/* eslint-disable @typescript-eslint/require-await -- async mock implementations model Paystack calls */
jest.mock('./paystack.client', () => ({
  ...jest.requireActual<object>('./paystack.client'),
  paystackConfigured: jest.fn(() => true),
  initiateTransfer: jest.fn(),
  verifyTransfer: jest.fn(),
}));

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
  walletBalance,
  withdrawAsCreator,
} from '../test-support/finance-db';
import { CommissionService } from './commission.service';
import { DisputesService } from './disputes.service';
import { initiateTransfer, verifyTransfer } from './paystack.client';
import { PayoutService } from './payout.service';
import { WalletService } from './wallet.service';

const transfer = initiateTransfer as jest.MockedFunction<
  typeof initiateTransfer
>;
const verify = verifyTransfer as jest.MockedFunction<typeof verifyTransfer>;

const COMPENSATION = 500_000;

describeWithDb('Platform commission (real database, mocked Paystack)', () => {
  let prisma: PrismaService;
  let wallets: WalletService;
  let selection: SelectionService;
  let payouts: PayoutService;
  let disputes: DisputesService;
  let commission: CommissionService;

  beforeAll(async () => {
    prisma = createTestPrisma();
    await prisma.$connect();
    const workspace = new WorkspaceService(prisma);
    const notifications = testNotifications(prisma);
    wallets = new WalletService(prisma, workspace, notifications);
    selection = new SelectionService(prisma, workspace, wallets, notifications);
    payouts = new PayoutService(prisma, workspace, notifications);
    disputes = new DisputesService(prisma, workspace, payouts, notifications);
    commission = new CommissionService(prisma, workspace);
  });
  afterAll(() => prisma.$disconnect());
  beforeEach(async () => {
    await resetDatabase(prisma);
    transfer.mockReset();
    verify.mockReset();
    transfer.mockImplementation(async (input) => ({
      transfer_code: 'TRF',
      status: 'pending',
      reference: input.reference,
    }));
  });

  let adminCount = 0;
  async function platformAdmin() {
    return prisma.user.create({
      data: {
        email: `admin-${(adminCount += 1)}-${Date.now()}@test.woosh`,
        name: 'Ops Admin',
        status: 'ACTIVE',
        emailVerified: new Date(),
        isPlatformAdmin: true,
      },
    });
  }

  async function setRate(percent: number) {
    const admin = await platformAdmin();
    return commission.setGlobal(admin.id, percent);
  }

  /** A funded brand with one creator application at the agreed compensation. */
  async function hire(input: { balance: number; rate?: number }) {
    const { owner, brand } = await createFundedBrand(prisma, input.balance);
    const creator = await createCreator(prisma);
    const { application } = await createApplication(prisma, {
      brandId: brand.id,
      creatorProfileId: creator.profile.id,
      rate: input.rate ?? COMPENSATION,
    });
    return { owner, brand, creator, application };
  }

  /** Another creator applying to a brief from the same brand. */
  async function anotherApplication(brandId: string, rate = COMPENSATION) {
    const creator = await createCreator(prisma);
    const { application } = await createApplication(prisma, {
      brandId,
      creatorProfileId: creator.profile.id,
      rate,
    });
    return { creator, application };
  }

  const obligationFor = (applicationCreatorId: string) =>
    prisma.paymentObligation.findFirstOrThrow({
      where: { participant: { creatorProfileId: applicationCreatorId } },
    });
  const feeRows = (obligationId?: string) =>
    prisma.ledgerTransaction.findMany({
      where: { type: 'FEE', ...(obligationId ? { obligationId } : {}) },
    });
  const payoutRows = (obligationId: string) =>
    prisma.ledgerTransaction.findMany({
      where: { obligationId, type: 'PAYOUT' },
      orderBy: { createdAt: 'asc' },
    });

  /** Approves through the real approval path (which re-checks the reservation). */
  async function approveAndOpenRelease(
    obligation: {
      id: string;
      campaignParticipantId: string;
    },
    ownerId: string,
    creatorProfileId: string,
  ) {
    await prisma.$transaction((tx) =>
      wallets.approveOnDeliverableApprove(
        tx,
        obligation.campaignParticipantId,
        ownerId,
      ),
    );
    await prisma.paymentObligation.update({
      where: { id: obligation.id },
      data: { availableAt: new Date(Date.now() - 60_000) },
    });
    await prisma.creatorPayoutAccount.create({
      data: {
        creatorProfileId,
        bankCode: '058',
        recipientCode: 'RCP_test',
        verifiedAt: new Date(),
      },
    });
  }

  async function startPayout(obligationId: string, ownerId: string) {
    await withdrawAsCreator(prisma, payouts, obligationId);
    const [attempt] = await payoutRows(obligationId);
    return attempt;
  }

  const webhook = (
    reference: string,
    outcome: 'success' | 'failed' | 'reversed',
    amountKobo = COMPENSATION * 100,
  ) =>
    payouts.completeFromWebhook({
      reference,
      success: outcome === 'success',
      reversed: outcome === 'reversed',
      failureReason: outcome === 'success' ? undefined : 'Bank said no',
      amountKobo,
      currency: 'NGN',
    });

  describe('admin configuration', () => {
    it('defaults to 0% with no history until an admin saves a rate', async () => {
      const admin = await platformAdmin();
      expect(await commission.getGlobal(admin.id)).toEqual({
        scope: 'global',
        ratePercent: 0,
        rateBps: 0,
        updatedAt: null,
        updatedBy: null,
      });
    });

    it('persists the rate with who changed it and when, and audits the change', async () => {
      const admin = await platformAdmin();
      const saved = await commission.setGlobal(admin.id, 12.5);
      expect(saved).toMatchObject({
        ratePercent: 12.5,
        rateBps: 1_250,
        updatedBy: { id: admin.id, name: 'Ops Admin' },
      });
      expect(saved.updatedAt).toBeInstanceOf(Date);
      expect(await commission.getGlobal(admin.id)).toMatchObject({
        rateBps: 1_250,
      });

      await commission.setGlobal(admin.id, 0);
      const audits = await prisma.auditEvent.findMany({
        where: { action: 'commission.rate.update' },
        orderBy: { createdAt: 'asc' },
      });
      expect(audits.map((row) => [row.actorId, row.before, row.after])).toEqual(
        [
          [admin.id, { rateBps: 0 }, { rateBps: 1_250 }],
          [admin.id, { rateBps: 1_250 }, { rateBps: 0 }],
        ],
      );
    });

    it('refuses brand owners, creators and unknown users, on read and on write', async () => {
      const { owner, creator } = await hire({ balance: 0 });
      for (const userId of [owner.id, creator.user.id, 'missing-user']) {
        await expect(commission.getGlobal(userId)).rejects.toBeInstanceOf(
          ForbiddenException,
        );
        await expect(commission.setGlobal(userId, 15)).rejects.toBeInstanceOf(
          ForbiddenException,
        );
      }
      expect(await prisma.commissionSetting.count()).toBe(0);
    });

    it('rejects invalid percentages without changing the saved rate', async () => {
      const admin = await platformAdmin();
      await commission.setGlobal(admin.id, 10);
      for (const value of [-1, 100.5, 12.345, Number.NaN, '15', null]) {
        await expect(
          commission.setGlobal(admin.id, value),
        ).rejects.toBeInstanceOf(BadRequestException);
      }
      expect(await commission.getGlobal(admin.id)).toMatchObject({
        rateBps: 1_000,
      });
    });

    it('the database itself refuses an out-of-range rate', async () => {
      await expect(
        prisma.commissionSetting.create({
          data: { scope: 'global', rateBps: 10_001 },
        }),
      ).rejects.toThrow();
    });
  });

  describe('at 0% (the initial state)', () => {
    it('debits only the compensation, pays it in full and records no commission', async () => {
      const { owner, brand, creator, application } = await hire({
        balance: COMPENSATION,
      });

      const accepted = await selection.accept(owner.id, application.id);

      expect(accepted).toMatchObject({
        platformFee: 0,
        platformFeeRateBps: 0,
        brandTotal: COMPENSATION,
      });
      expect(await walletBalance(prisma, brand.id)).toBe(0);
      const obligation = await obligationFor(creator.profile.id);
      expect(Number(obligation.grossAmount)).toBe(COMPENSATION);
      expect(Number(obligation.platformFee)).toBe(0);
      expect(Number(obligation.netAmount)).toBe(COMPENSATION);
      expect(obligation.platformFeeRateBps).toBe(0);
      expect(await feeRows()).toHaveLength(0);

      await approveAndOpenRelease(obligation, owner.id, creator.profile.id);
      const attempt = await startPayout(obligation.id, owner.id);
      expect(Number(attempt.amount)).toBe(COMPENSATION);
      await webhook(attempt.providerReference!, 'success');
      expect((await obligationFor(creator.profile.id)).status).toBe('PAID');
      expect(await feeRows()).toHaveLength(0);
    });
  });

  describe('at a configured non-zero rate', () => {
    it('charges compensation + commission to the brand and records the commission as pending', async () => {
      await setRate(15);
      const { owner, brand, creator, application } = await hire({
        balance: 600_000,
      });

      const accepted = await selection.accept(owner.id, application.id);

      expect(accepted).toMatchObject({
        agreedRate: COMPENSATION,
        platformFee: 75_000,
        platformFeeRateBps: 1_500,
        brandTotal: 575_000,
      });
      expect(await walletBalance(prisma, brand.id)).toBe(25_000);
      const obligation = await obligationFor(creator.profile.id);
      expect(Number(obligation.grossAmount)).toBe(COMPENSATION);
      expect(Number(obligation.platformFee)).toBe(75_000);
      expect(Number(obligation.netAmount)).toBe(COMPENSATION);
      expect(obligation.platformFeeRateBps).toBe(1_500);

      const commit = await prisma.ledgerTransaction.findUniqueOrThrow({
        where: { idempotencyKey: `commit_${obligation.campaignParticipantId}` },
      });
      expect(Number(commit.amount)).toBe(575_000);
      const fees = await feeRows(obligation.id);
      expect(fees).toHaveLength(1);
      expect(fees[0]).toMatchObject({
        status: 'PENDING',
        idempotencyKey: `fee_${obligation.id}`,
      });
      expect(Number(fees[0].amount)).toBe(75_000);
    });

    it('explains the full total when the wallet cannot cover compensation + commission', async () => {
      await setRate(15);
      const { owner, brand, application } = await hire({ balance: 570_000 });

      await expect(selection.accept(owner.id, application.id)).rejects.toThrow(
        'Your available balance is ₦570,000, but accepting this creator requires ₦575,000, including the Woosh platform fee of ₦75,000 (15%). Please add ₦5,000 to your wallet to continue.',
      );

      expect(await walletBalance(prisma, brand.id)).toBe(570_000);
      expect(await prisma.paymentObligation.count()).toBe(0);
      expect(await feeRows()).toHaveLength(0);
    });

    it('duplicate and concurrent accepts charge and record the commission exactly once', async () => {
      await setRate(15);
      const { owner, brand, creator, application } = await hire({
        balance: 2_000_000,
      });

      const results = await Promise.allSettled([
        selection.accept(owner.id, application.id),
        selection.accept(owner.id, application.id),
        selection.accept(owner.id, application.id),
      ]);

      expect(results.filter((row) => row.status === 'fulfilled')).toHaveLength(
        1,
      );
      expect(await walletBalance(prisma, brand.id)).toBe(2_000_000 - 575_000);
      const obligation = await obligationFor(creator.profile.id);
      // Retrying the commitment itself is a no-op too.
      await wallets.commitOnAccept({
        brandId: brand.id,
        campaignParticipantId: obligation.campaignParticipantId,
        gross: COMPENSATION,
        currency: 'NGN',
        actorUserId: owner.id,
      });
      expect(await walletBalance(prisma, brand.id)).toBe(2_000_000 - 575_000);
      expect(await prisma.paymentObligation.count()).toBe(1);
      expect(await feeRows()).toHaveLength(1);
    });

    it('a payout success pays the full compensation and earns the commission once', async () => {
      await setRate(15);
      const { owner, creator, application } = await hire({ balance: 575_000 });
      await selection.accept(owner.id, application.id);
      const obligation = await obligationFor(creator.profile.id);
      await approveAndOpenRelease(obligation, owner.id, creator.profile.id);

      const attempt = await startPayout(obligation.id, owner.id);
      expect(Number(attempt.amount)).toBe(COMPENSATION);
      expect(transfer).toHaveBeenCalledWith(
        expect.objectContaining({ amountMajor: COMPENSATION }),
      );
      expect((await feeRows(obligation.id))[0].status).toBe('PENDING');

      await Promise.all([
        webhook(attempt.providerReference!, 'success'),
        webhook(attempt.providerReference!, 'success'),
      ]);
      await webhook(attempt.providerReference!, 'success');

      const fees = await feeRows(obligation.id);
      expect(fees).toHaveLength(1);
      expect(fees[0].status).toBe('SUCCEEDED');
      expect(fees[0].completedAt).not.toBeNull();
      expect((await obligationFor(creator.profile.id)).status).toBe('PAID');
    });

    it('a failed transfer leaves the commission pending (not earned, not refunded)', async () => {
      await setRate(15);
      const { owner, brand, creator, application } = await hire({
        balance: 575_000,
      });
      await selection.accept(owner.id, application.id);
      const obligation = await obligationFor(creator.profile.id);
      await approveAndOpenRelease(obligation, owner.id, creator.profile.id);
      const attempt = await startPayout(obligation.id, owner.id);

      await webhook(attempt.providerReference!, 'failed');

      expect((await obligationFor(creator.profile.id)).status).toBe('FAILED');
      expect((await feeRows(obligation.id))[0].status).toBe('PENDING');
      expect(await walletBalance(prisma, brand.id)).toBe(0);
    });

    it('a transfer reversed before payment refunds compensation + commission and reverses the commission once', async () => {
      await setRate(15);
      const { owner, brand, creator, application } = await hire({
        balance: 575_000,
      });
      await selection.accept(owner.id, application.id);
      const obligation = await obligationFor(creator.profile.id);
      await approveAndOpenRelease(obligation, owner.id, creator.profile.id);
      const attempt = await startPayout(obligation.id, owner.id);

      await Promise.allSettled([
        webhook(attempt.providerReference!, 'reversed'),
        webhook(attempt.providerReference!, 'reversed'),
      ]);
      await webhook(attempt.providerReference!, 'reversed');

      expect((await obligationFor(creator.profile.id)).status).toBe('REVERSED');
      expect(await walletBalance(prisma, brand.id)).toBe(575_000);
      const refunds = await prisma.ledgerTransaction.findMany({
        where: { type: 'REFUND' },
      });
      expect(refunds).toHaveLength(1);
      expect(Number(refunds[0].amount)).toBe(575_000);
      const fees = await feeRows(obligation.id);
      expect(fees).toHaveLength(1);
      expect(fees[0].status).toBe('REVERSED');
    });

    it('a reversal after payment un-earns the commission; a dispute refund then reverses it', async () => {
      await setRate(15);
      const { owner, brand, creator, application } = await hire({
        balance: 575_000,
      });
      await selection.accept(owner.id, application.id);
      const obligation = await obligationFor(creator.profile.id);
      await approveAndOpenRelease(obligation, owner.id, creator.profile.id);
      const attempt = await startPayout(obligation.id, owner.id);
      await webhook(attempt.providerReference!, 'success');
      expect((await feeRows(obligation.id))[0].status).toBe('SUCCEEDED');

      await webhook(attempt.providerReference!, 'reversed');
      await webhook(attempt.providerReference!, 'reversed');

      expect((await obligationFor(creator.profile.id)).status).toBe('FAILED');
      expect((await feeRows(obligation.id))[0].status).toBe('PENDING');
      expect(await walletBalance(prisma, brand.id)).toBe(0); // no money moved yet

      verify.mockResolvedValue({
        reference: attempt.providerReference!,
        status: 'reversed',
        amount: COMPENSATION * 100,
        currency: 'NGN',
      });
      const admin = await platformAdmin();
      const dispute = await disputes.open({
        actorUserId: owner.id,
        obligationId: obligation.id,
        category: 'PAYOUT_DELAY',
        subject: 'Payout reversed by the bank',
        description:
          'The creator was not paid; we want the reserved funds back.',
      });
      await disputes.resolve({
        disputeId: dispute.id,
        actorUserId: admin.id,
        resolutionType: 'REFUND_BRAND',
        resolution: 'Reversed payout refunded to the brand wallet.',
      });

      expect(await walletBalance(prisma, brand.id)).toBe(575_000);
      const fees = await feeRows(obligation.id);
      expect(fees).toHaveLength(1);
      expect(fees[0].status).toBe('REVERSED');
    });

    it('a dispute resolved REFUND_BRAND before any payout refunds both and reverses the commission', async () => {
      await setRate(15);
      const { owner, brand, creator, application } = await hire({
        balance: 575_000,
      });
      await selection.accept(owner.id, application.id);
      const obligation = await obligationFor(creator.profile.id);
      await approveAndOpenRelease(obligation, owner.id, creator.profile.id);
      const admin = await platformAdmin();
      const dispute = await disputes.open({
        actorUserId: owner.id,
        obligationId: obligation.id,
        category: 'PAYOUT_DELAY',
        subject: 'Work was not delivered as agreed',
        description: 'The reel was never posted on the agreed channel.',
      });

      await disputes.resolve({
        disputeId: dispute.id,
        actorUserId: admin.id,
        resolutionType: 'REFUND_BRAND',
        resolution: 'Work not delivered; brand refunded in full.',
      });

      expect((await obligationFor(creator.profile.id)).status).toBe('REVERSED');
      expect(await walletBalance(prisma, brand.id)).toBe(575_000);
      const [refund] = await prisma.ledgerTransaction.findMany({
        where: { type: 'REFUND' },
      });
      expect(Number(refund.amount)).toBe(575_000);
      expect((await feeRows(obligation.id))[0].status).toBe('REVERSED');
    });

    it('a dispute resolved RELEASE_PAYOUT keeps the commission pending until the payout succeeds', async () => {
      await setRate(15);
      const { owner, creator, application } = await hire({ balance: 575_000 });
      await selection.accept(owner.id, application.id);
      const obligation = await obligationFor(creator.profile.id);
      await approveAndOpenRelease(obligation, owner.id, creator.profile.id);
      const admin = await platformAdmin();
      const dispute = await disputes.open({
        actorUserId: owner.id,
        obligationId: obligation.id,
        category: 'PAYOUT_DELAY',
        subject: 'Checking the final cut',
        description: 'We want to confirm the final cut before payout.',
      });
      await disputes.resolve({
        disputeId: dispute.id,
        actorUserId: admin.id,
        resolutionType: 'RELEASE_PAYOUT',
        resolution: 'Final cut confirmed; release the payout.',
      });
      expect((await feeRows(obligation.id))[0].status).toBe('PENDING');

      const attempt = await startPayout(obligation.id, owner.id);
      await webhook(attempt.providerReference!, 'success');
      expect((await feeRows(obligation.id))[0].status).toBe('SUCCEEDED');
    });

    it('never shows the commission ledger row to the creator', async () => {
      await setRate(15);
      const { owner, creator, application } = await hire({ balance: 575_000 });
      await selection.accept(owner.id, application.id);
      const obligation = await obligationFor(creator.profile.id);

      const [earning] = await payouts.listCreatorEarnings(creator.profile.id);
      const single = await payouts.getForActor(obligation.id, creator.user.id);
      const brandView = await payouts.getForActor(obligation.id, owner.id);

      expect(earning.netAmount).toBe(COMPENSATION);
      expect(earning.transactions?.some((row) => row.type === 'FEE')).toBe(
        false,
      );
      expect(single.transactions?.some((row) => row.type === 'FEE')).toBe(
        false,
      );
      // Nor to the brand: the commission is in its breakdown, not a separate ledger line.
      expect(brandView.transactions?.some((row) => row.type === 'FEE')).toBe(
        false,
      );
      expect(brandView).toMatchObject({
        brandBreakdown: { commission: 75_000 },
      });
    });
  });

  describe('changing the rate', () => {
    it('applies only to new hires; existing obligations keep their rate, amounts and reservation', async () => {
      await setRate(10);
      const { owner, brand, creator, application } = await hire({
        balance: 2_000_000,
      });
      await selection.accept(owner.id, application.id);
      const first = await obligationFor(creator.profile.id);

      await setRate(20);
      const second = await anotherApplication(brand.id);
      await selection.accept(owner.id, second.application.id);

      const firstAfter = await obligationFor(creator.profile.id);
      const secondOb = await obligationFor(second.creator.profile.id);
      expect(firstAfter.platformFeeRateBps).toBe(1_000);
      expect(Number(firstAfter.platformFee)).toBe(50_000);
      expect(firstAfter.updatedAt).toEqual(first.updatedAt);
      expect(secondOb.platformFeeRateBps).toBe(2_000);
      expect(Number(secondOb.platformFee)).toBe(100_000);
      expect(await walletBalance(prisma, brand.id)).toBe(
        2_000_000 - 550_000 - 600_000,
      );

      // The 10% reservation is still recognised after the rate moved to 20%.
      await approveAndOpenRelease(firstAfter, owner.id, creator.profile.id);
      const attempt = await startPayout(firstAfter.id, owner.id);
      expect(Number(attempt.amount)).toBe(COMPENSATION);
      await webhook(attempt.providerReference!, 'success');
      expect((await feeRows(firstAfter.id))[0].status).toBe('SUCCEEDED');
      expect(Number((await feeRows(firstAfter.id))[0].amount)).toBe(50_000);
    });

    it('a 0% obligation from before commission existed still approves and pays out unchanged', async () => {
      const { owner, brand, creator, application } = await hire({
        balance: COMPENSATION,
      });
      await selection.accept(owner.id, application.id);
      // Simulate a row created before the snapshot column existed.
      const legacy = await prisma.paymentObligation.update({
        where: { id: (await obligationFor(creator.profile.id)).id },
        data: { platformFeeRateBps: null },
      });

      await setRate(15);
      await approveAndOpenRelease(legacy, owner.id, creator.profile.id);
      const attempt = await startPayout(legacy.id, owner.id);
      await webhook(attempt.providerReference!, 'success');

      const after = await obligationFor(creator.profile.id);
      expect(after.status).toBe('PAID');
      expect(Number(after.grossAmount)).toBe(COMPENSATION);
      expect(Number(after.platformFee)).toBe(0);
      expect(Number(after.netAmount)).toBe(COMPENSATION);
      expect(after.platformFeeRateBps).toBeNull();
      expect(Number(attempt.amount)).toBe(COMPENSATION);
      expect(await walletBalance(prisma, brand.id)).toBe(0);
      expect(await feeRows()).toHaveLength(0);
    });
  });
});
