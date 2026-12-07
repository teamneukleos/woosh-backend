/* eslint-disable @typescript-eslint/require-await -- async mock implementations model Paystack calls */
jest.mock('./paystack.client', () => ({
  ...jest.requireActual<object>('./paystack.client'),
  paystackConfigured: jest.fn(() => true),
  initiateTransfer: jest.fn(),
  verifyTransfer: jest.fn(),
}));

import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { CampaignAccessService } from '../campaign/access.service';
import { DeliverablesService } from '../campaign/deliverables.service';
import { SelectionService } from '../marketplace/selection.service';
import { WorkspaceService } from '../organisation/workspace.service';
import { PrismaService } from '../prisma/prisma.service';
import type { StorageService } from '../storage/storage.service';
import {
  createApplication,
  createCreator,
  createFundedBrand,
  createTestPrisma,
  describeWithDb,
  resetDatabase,
  walletBalance,
} from '../test-support/finance-db';
import { testNotifications } from '../test-support/notifications';
import { CommissionService } from './commission.service';
import { DisputesService } from './disputes.service';
import {
  initiateTransfer,
  PaystackError,
  PaystackTimeoutError,
  verifyTransfer,
} from './paystack.client';
import { PayoutService } from './payout.service';
import { WalletService } from './wallet.service';

const transfer = initiateTransfer as jest.MockedFunction<
  typeof initiateTransfer
>;
const verify = verifyTransfer as jest.MockedFunction<typeof verifyTransfer>;
const RETIRED_FLAG = 'WOOSH_TEMP_IMMEDIATE_PAYOUT_RELEASE';
const HOLD_MS = 72 * 60 * 60 * 1000;
const COMPENSATION = 40_000;

describeWithDb(
  'Creator-initiated withdrawals (real database, mocked Paystack)',
  () => {
    let prisma: PrismaService;
    let selection: SelectionService;
    let deliverables: DeliverablesService;
    let payouts: PayoutService;
    let disputes: DisputesService;
    let commission: CommissionService;
    const original = process.env[RETIRED_FLAG];

    beforeAll(async () => {
      prisma = createTestPrisma();
      await prisma.$connect();
      const workspace = new WorkspaceService(prisma);
      const notifications = testNotifications(prisma);
      const wallets = new WalletService(prisma, workspace, notifications);
      selection = new SelectionService(
        prisma,
        workspace,
        wallets,
        notifications,
      );
      deliverables = new DeliverablesService(
        prisma,
        new CampaignAccessService(prisma, workspace),
        workspace,
        wallets,
        {} as StorageService,
        notifications,
      );
      payouts = new PayoutService(prisma, workspace, notifications);
      disputes = new DisputesService(prisma, workspace, payouts, notifications);
      commission = new CommissionService(prisma, workspace);
    });
    afterAll(async () => {
      if (original === undefined) delete process.env[RETIRED_FLAG];
      else process.env[RETIRED_FLAG] = original;
      await prisma.$disconnect();
    });
    beforeEach(async () => {
      await resetDatabase(prisma);
      delete process.env[RETIRED_FLAG];
      transfer.mockReset();
      verify.mockReset();
      transfer.mockImplementation(async (input) => ({
        transfer_code: 'TRF_W',
        status: 'pending',
        reference: input.reference,
      }));
    });

    /** A real accepted campaign with one submitted deliverable, at a 15% platform fee. */
    async function submittedWork(
      options: { payoutAccount?: 'verified' | 'unverified' | 'none' } = {},
    ) {
      const admin = await prisma.user.create({
        data: {
          email: `admin-${Date.now()}-${Math.random()}@test.woosh`,
          status: 'ACTIVE',
          emailVerified: new Date(),
          isPlatformAdmin: true,
        },
      });
      await commission.setGlobal(admin.id, 15);
      const { owner, brand } = await createFundedBrand(prisma, 100_000);
      const creator = await createCreator(prisma);
      const { application } = await createApplication(prisma, {
        brandId: brand.id,
        creatorProfileId: creator.profile.id,
        rate: COMPENSATION,
      });
      const accepted = await selection.accept(owner.id, application.id);
      await prisma.campaignParticipant.updateMany({
        where: { campaignId: accepted.campaignId },
        data: { termsAcceptedAt: new Date() },
      });
      const [row] = await prisma.deliverable.findMany({
        where: { campaignId: accepted.campaignId },
      });
      await prisma.deliverable.update({
        where: { id: row.id },
        data: { state: 'DRAFT_SUBMITTED' },
      });
      await prisma.submission.create({
        data: {
          deliverableId: row.id,
          version: 1,
          submittedById: creator.user.id,
          draftUrl: 'https://example.com/draft',
        },
      });
      const account = options.payoutAccount ?? 'verified';
      if (account !== 'none') {
        await prisma.creatorPayoutAccount.create({
          data: {
            creatorProfileId: creator.profile.id,
            bankCode: '058',
            recipientCode: 'RCP_test',
            verifiedAt: account === 'verified' ? new Date() : null,
          },
        });
      }
      const obligation = await prisma.paymentObligation.findFirstOrThrow();
      return {
        admin,
        owner,
        brand,
        creator,
        deliverableId: row.id,
        obligationId: obligation.id,
      };
    }

    /** Approved and past the 72-hour hold. */
    async function withdrawable(options?: Parameters<typeof submittedWork>[0]) {
      const work = await submittedWork(options);
      await deliverables.approve(work.owner.id, work.deliverableId);
      await prisma.paymentObligation.update({
        where: { id: work.obligationId },
        data: { availableAt: new Date(Date.now() - 60_000) },
      });
      return work;
    }

    const payment = (id: string) =>
      prisma.paymentObligation.findUniqueOrThrow({ where: { id } });
    const payoutRows = (obligationId: string) =>
      prisma.ledgerTransaction.findMany({
        where: { obligationId, type: 'PAYOUT' },
        orderBy: { createdAt: 'asc' },
      });
    const earning = async (creatorProfileId: string) =>
      (await payouts.listCreatorEarnings(creatorProfileId))[0];
    const withdraw = (
      obligationId: string,
      creatorProfileId: string,
      now?: Date,
    ) => payouts.initiatePayout({ obligationId, creatorProfileId, now });
    const webhook = (reference: string, outcome: 'success' | 'failed') =>
      payouts.completeFromWebhook({
        reference,
        success: outcome === 'success',
        failureReason:
          outcome === 'failed' ? 'Bank rejected the transfer' : undefined,
        amountKobo: COMPENSATION * 100,
        currency: 'NGN',
      });
    const record = (
      reference: string,
      status: 'success' | 'failed' | 'pending',
    ) => ({
      reference,
      status,
      amount: COMPENSATION * 100,
      currency: 'NGN',
    });

    describe('72-hour hold', () => {
      it('final approval starts a 72-hour hold: On hold, not withdrawable, and nothing is sent', async () => {
        const { owner, creator, deliverableId, obligationId } =
          await submittedWork();
        const before = Date.now();

        await deliverables.approve(owner.id, deliverableId);

        const releaseAt = (await payment(obligationId)).availableAt!.getTime();
        expect(releaseAt).toBeGreaterThanOrEqual(before + HOLD_MS);
        expect(releaseAt).toBeLessThanOrEqual(Date.now() + HOLD_MS);
        expect(await earning(creator.profile.id)).toMatchObject({
          stage: 'pending',
          canWithdraw: false,
        });
        expect(transfer).not.toHaveBeenCalled();
        expect(await payoutRows(obligationId)).toHaveLength(0);
      });

      it('the retired immediate-release flag no longer shortens the hold', async () => {
        process.env[RETIRED_FLAG] = 'true';
        const { owner, creator, deliverableId, obligationId } =
          await submittedWork();
        const before = Date.now();

        await deliverables.approve(owner.id, deliverableId);

        expect(
          (await payment(obligationId)).availableAt!.getTime(),
        ).toBeGreaterThanOrEqual(before + HOLD_MS);
        expect(await earning(creator.profile.id)).toMatchObject({
          stage: 'pending',
          canWithdraw: false,
        });
      });

      it('a withdrawal during the hold is refused by the backend with the exact availability time', async () => {
        const { owner, creator, deliverableId, obligationId } =
          await submittedWork();
        await deliverables.approve(owner.id, deliverableId);
        const availableAt = (await payment(obligationId)).availableAt!;
        const now = new Date(
          availableAt.getTime() - (26 * 60 + 30) * 60 * 1000,
        );

        const error = await withdraw(
          obligationId,
          creator.profile.id,
          now,
        ).then(
          () => null,
          (caught: unknown) => caught,
        );

        expect(error).toBeInstanceOf(BadRequestException);
        const body = (error as BadRequestException).getResponse() as Record<
          string,
          unknown
        >;
        expect(body).toMatchObject({
          code: 'PAYOUT_ON_HOLD',
          availableAt: availableAt.toISOString(),
          remainingSeconds: (26 * 60 + 30) * 60,
        });
        expect(String(body.message)).toMatch(/72-hour hold/);
        expect(String(body.message)).toMatch(/in 1 day 3 hours/);
        expect(transfer).not.toHaveBeenCalled();
        expect((await payment(obligationId)).status).toBe('APPROVED');
      });

      it('one second before the hold ends is still refused', async () => {
        const { owner, creator, deliverableId, obligationId } =
          await submittedWork();
        await deliverables.approve(owner.id, deliverableId);
        const availableAt = (await payment(obligationId)).availableAt!;

        await expect(
          withdraw(
            obligationId,
            creator.profile.id,
            new Date(availableAt.getTime() - 1000),
          ),
        ).rejects.toMatchObject({ response: { code: 'PAYOUT_ON_HOLD' } });
        expect(transfer).not.toHaveBeenCalled();
      });

      it('exactly when the hold ends the withdrawal is accepted', async () => {
        const { owner, creator, deliverableId, obligationId } =
          await submittedWork();
        await deliverables.approve(owner.id, deliverableId);
        const availableAt = (await payment(obligationId)).availableAt!;

        const result = await withdraw(
          obligationId,
          creator.profile.id,
          availableAt,
        );

        expect(result.status).toBe('processing');
        expect(transfer).toHaveBeenCalledTimes(1);
      });

      it('after the hold the earnings are Ready to withdraw', async () => {
        const { creator } = await withdrawable();
        expect(await earning(creator.profile.id)).toMatchObject({
          stage: 'ready',
          canWithdraw: true,
        });
      });

      it('work that is not approved yet cannot be withdrawn', async () => {
        const { creator, obligationId } = await submittedWork();
        expect(await earning(creator.profile.id)).toMatchObject({
          stage: 'reserved',
          canWithdraw: false,
        });
        await expect(
          withdraw(obligationId, creator.profile.id),
        ).rejects.toThrow('Cannot payout from status COMMITTED.');
        expect(transfer).not.toHaveBeenCalled();
      });
    });

    describe('withdrawal', () => {
      it('pays exactly the agreed compensation (platform fee stays brand-side) and is Paid only after Paystack confirms', async () => {
        const { brand, creator, obligationId } = await withdrawable();

        const result = await withdraw(obligationId, creator.profile.id);

        expect(result.status).toBe('processing');
        expect(transfer).toHaveBeenCalledTimes(1);
        expect(transfer).toHaveBeenCalledWith(
          expect.objectContaining({
            amountMajor: COMPENSATION,
            recipientCode: 'RCP_test',
          }),
        );
        const row = await payment(obligationId);
        expect(row.status).toBe('PROCESSING');
        expect(Number(row.netAmount)).toBe(COMPENSATION);
        expect(Number(row.platformFee)).toBe(6_000); // 15% of 40,000, paid by the brand
        expect(await walletBalance(prisma, brand.id)).toBe(100_000 - 46_000);
        expect(await earning(creator.profile.id)).toMatchObject({
          stage: 'processing',
          canWithdraw: false,
        });
        const [attempt] = await payoutRows(obligationId);
        expect(attempt.providerReference).toBe(`payout_${obligationId}_1`);
        expect(attempt.metadata).toMatchObject({ initiatedBy: 'creator' });

        await webhook(attempt.providerReference!, 'success');

        expect((await payment(obligationId)).status).toBe('PAID');
        expect(await earning(creator.profile.id)).toMatchObject({
          stage: 'paid',
          canWithdraw: false,
        });
        const fee = await prisma.ledgerTransaction.findFirstOrThrow({
          where: { type: 'FEE' },
        });
        expect(fee.status).toBe('SUCCEEDED');
      });

      it('only the creator who owns the payment can withdraw it', async () => {
        const { obligationId } = await withdrawable();
        const other = await createCreator(prisma);

        await expect(
          withdraw(obligationId, other.profile.id),
        ).rejects.toBeInstanceOf(ForbiddenException);
        await expect(withdraw(obligationId, other.profile.id)).rejects.toThrow(
          'You can only withdraw your own earnings.',
        );
        expect(transfer).not.toHaveBeenCalled();
        expect((await payment(obligationId)).status).toBe('APPROVED');
      });

      it('duplicate and concurrent withdraw requests create exactly one Paystack transfer', async () => {
        const { creator, obligationId } = await withdrawable();

        await Promise.allSettled(
          Array.from({ length: 5 }, () =>
            withdraw(obligationId, creator.profile.id),
          ),
        );
        await withdraw(obligationId, creator.profile.id);

        expect(transfer).toHaveBeenCalledTimes(1);
        expect(await payoutRows(obligationId)).toHaveLength(1);
        expect((await payment(obligationId)).status).toBe('PROCESSING');
      });

      it('a disputed payment cannot be withdrawn', async () => {
        const { owner, creator, deliverableId, obligationId } =
          await submittedWork();
        await deliverables.approve(owner.id, deliverableId);
        await disputes.open({
          actorUserId: owner.id,
          obligationId,
          category: 'PAYOUT_DELAY',
          subject: 'Hold this payout',
          description: 'We need to check the final cut before paying out.',
        });
        await prisma.paymentObligation.update({
          where: { id: obligationId },
          data: { availableAt: new Date(Date.now() - 60_000) },
        });

        expect(await earning(creator.profile.id)).toMatchObject({
          stage: 'attention',
          canWithdraw: false,
        });
        await expect(
          withdraw(obligationId, creator.profile.id),
        ).rejects.toThrow('Cannot payout from status DISPUTED.');
        expect(transfer).not.toHaveBeenCalled();
      });

      it('a reversed (refunded) payment cannot be withdrawn', async () => {
        const { admin, owner, creator, deliverableId, obligationId } =
          await submittedWork();
        await deliverables.approve(owner.id, deliverableId);
        const dispute = await disputes.open({
          actorUserId: owner.id,
          obligationId,
          category: 'PAYOUT_DELAY',
          subject: 'Refund this hire',
          description: 'The work was not delivered as agreed.',
        });
        await disputes.resolve({
          disputeId: dispute.id,
          actorUserId: admin.id,
          resolutionType: 'REFUND_BRAND',
          resolution: 'Work not delivered; refunded to the brand.',
        });

        expect((await payment(obligationId)).status).toBe('REVERSED');
        await expect(
          withdraw(obligationId, creator.profile.id),
        ).rejects.toThrow('Cannot payout from status REVERSED.');
        expect(transfer).not.toHaveBeenCalled();
      });

      it('needs a payout account: Ready, but no Withdraw until one is verified', async () => {
        const { creator, obligationId } = await withdrawable({
          payoutAccount: 'none',
        });

        expect(await earning(creator.profile.id)).toMatchObject({
          stage: 'ready',
          canWithdraw: false,
        });
        await expect(
          withdraw(obligationId, creator.profile.id),
        ).rejects.toThrow(/payout bank account/);
        expect(transfer).not.toHaveBeenCalled();
      });

      it('an unverified payout account is refused', async () => {
        const { creator, obligationId } = await withdrawable({
          payoutAccount: 'unverified',
        });

        expect(await earning(creator.profile.id)).toMatchObject({
          canWithdraw: false,
        });
        await expect(
          withdraw(obligationId, creator.profile.id),
        ).rejects.toThrow(/payout bank account/);
        expect(transfer).not.toHaveBeenCalled();
        expect((await payment(obligationId)).status).toBe('APPROVED');
      });
    });

    describe('Paystack outcomes', () => {
      it('failure webhook: never Paid, no automatic retry, and an admin-authorised retry uses one new reference', async () => {
        const { admin, creator, obligationId } = await withdrawable();
        await withdraw(obligationId, creator.profile.id);
        const [attempt] = await payoutRows(obligationId);

        await webhook(attempt.providerReference!, 'failed');

        expect((await payment(obligationId)).status).toBe('FAILED');
        expect(await earning(creator.profile.id)).toMatchObject({
          stage: 'attention',
          canWithdraw: false,
        });
        await expect(
          withdraw(obligationId, creator.profile.id),
        ).rejects.toThrow(/manual recovery/i);
        expect(transfer).toHaveBeenCalledTimes(1);

        verify.mockResolvedValue(record(attempt.providerReference!, 'failed'));
        await payouts.authorizeRecoveryAttempt({
          obligationId,
          adminUserId: admin.id,
          reason: 'Creator fixed their bank details',
        });
        expect(await earning(creator.profile.id)).toMatchObject({
          canWithdraw: true,
        });

        await withdraw(obligationId, creator.profile.id);
        await withdraw(obligationId, creator.profile.id);

        const rows = await payoutRows(obligationId);
        expect(rows).toHaveLength(2);
        expect(rows[1].providerReference).toBe(`payout_${obligationId}_2`);
        expect(transfer).toHaveBeenCalledTimes(2);
      });

      it('definite rejection that Paystack never recorded: Retry withdrawal reuses the same reference', async () => {
        const { creator, obligationId } = await withdrawable();
        transfer.mockRejectedValueOnce(
          new PaystackError('Insufficient balance', 400),
        );
        verify.mockRejectedValue(new PaystackError('Transfer not found', 404));

        await expect(
          withdraw(obligationId, creator.profile.id),
        ).rejects.toThrow('Insufficient balance');
        expect((await payment(obligationId)).status).toBe('FAILED');
        expect(await earning(creator.profile.id)).toMatchObject({
          stage: 'attention',
          canWithdraw: true,
        });

        await withdraw(obligationId, creator.profile.id);

        const rows = await payoutRows(obligationId);
        expect(rows).toHaveLength(1);
        expect(transfer).toHaveBeenCalledTimes(2);
        expect(
          new Set(transfer.mock.calls.map(([input]) => input.reference)),
        ).toEqual(new Set([`payout_${obligationId}_1`]));
        expect((await payment(obligationId)).status).toBe('PROCESSING');
      });

      it('ambiguous response: stays Processing, a retry never re-sends, and checking later settles it', async () => {
        const { creator, obligationId } = await withdrawable();
        transfer.mockRejectedValue(
          new TypeError('fetch failed: socket hang up'),
        );

        const first = await withdraw(obligationId, creator.profile.id);
        expect(first.status).toBe('processing');
        expect((await payment(obligationId)).status).toBe('PROCESSING');

        // Immediate retries: the withdrawal is already with Paystack, nothing new is sent.
        await withdraw(obligationId, creator.profile.id);
        expect(transfer).toHaveBeenCalledTimes(1);

        // 30+ minutes later the creator checks again: Paystack is asked about this exact
        // reference, and the outcome settles without a second transfer.
        const [row] = await payoutRows(obligationId);
        verify.mockResolvedValue(record(row.providerReference!, 'success'));
        await prisma.paymentObligation.update({
          where: { id: obligationId },
          data: { processingAt: new Date(Date.now() - 60 * 60 * 1000) },
        });
        const later = await withdraw(obligationId, creator.profile.id);

        expect(later.status).toBe('paid');
        expect((await payment(obligationId)).status).toBe('PAID');
        expect(transfer).toHaveBeenCalledTimes(1);
        expect(await payoutRows(obligationId)).toHaveLength(1);
      });

      it('a Paystack timeout is ambiguous: stays Processing on the same reference, nothing is re-sent', async () => {
        const { creator, obligationId } = await withdrawable();
        transfer.mockRejectedValue(
          new PaystackTimeoutError('/transfer', 20_000),
        );

        const result = await withdraw(obligationId, creator.profile.id);

        expect(result).toMatchObject({
          status: 'processing',
          reference: `payout_${obligationId}_1`,
        });
        const row = await payment(obligationId);
        expect(row.status).toBe('PROCESSING');
        expect(row.failedAt).toBeNull();
        const [attempt] = await payoutRows(obligationId);
        expect(attempt).toMatchObject({
          status: 'PENDING',
          providerReference: `payout_${obligationId}_1`,
        });
        // Paystack was not even asked whether it failed: a timeout is never a failure.
        expect(verify).not.toHaveBeenCalled();
        expect(
          await prisma.auditEvent.count({
            where: { action: 'payment.payout.ambiguous' },
          }),
        ).toBe(1);

        // Retrying does not send again or open a new reference.
        await withdraw(obligationId, creator.profile.id);
        expect(transfer).toHaveBeenCalledTimes(1);
        expect(await payoutRows(obligationId)).toHaveLength(1);

        // Paystack later confirms it landed: settled under the same reference.
        verify.mockResolvedValue(record(attempt.providerReference!, 'success'));
        await prisma.paymentObligation.update({
          where: { id: obligationId },
          data: { processingAt: new Date(Date.now() - 60 * 60 * 1000) },
        });
        await payouts.reconcileProcessing();
        expect((await payment(obligationId)).status).toBe('PAID');
        expect(transfer).toHaveBeenCalledTimes(1);
      });

      it('a definite rejection is only treated as failed if the follow-up check confirms it; a timed-out check stays Processing', async () => {
        const { creator, obligationId } = await withdrawable();
        transfer.mockRejectedValueOnce(
          new PaystackError('Insufficient balance', 400),
        );
        verify.mockRejectedValue(
          new PaystackTimeoutError('/transfer/verify', 20_000),
        );

        const result = await withdraw(obligationId, creator.profile.id);

        expect(result.status).toBe('processing');
        expect((await payment(obligationId)).status).toBe('PROCESSING');
        const [attempt] = await payoutRows(obligationId);
        expect(attempt.status).toBe('PENDING');
        expect(transfer).toHaveBeenCalledTimes(1);
      });

      it('reconciliation settles a lost webhook without ever starting a transfer', async () => {
        const { creator, obligationId } = await withdrawable();
        await withdraw(obligationId, creator.profile.id);
        const [row] = await payoutRows(obligationId);
        verify.mockResolvedValue(record(row.providerReference!, 'success'));
        await prisma.paymentObligation.update({
          where: { id: obligationId },
          data: { processingAt: new Date(Date.now() - 60 * 60 * 1000) },
        });

        const result = await payouts.reconcileProcessing();

        expect(result.checked).toBe(1);
        expect((await payment(obligationId)).status).toBe('PAID');
        expect(transfer).toHaveBeenCalledTimes(1);
      });
    });

    describe('no automatic payouts', () => {
      it('nothing starts a transfer for released earnings until the creator withdraws', async () => {
        const { obligationId } = await withdrawable();

        expect('processAutomaticReleases' in payouts).toBe(false);
        await payouts.reconcileProcessing();

        expect(transfer).not.toHaveBeenCalled();
        expect((await payment(obligationId)).status).toBe('APPROVED');
        expect(await payoutRows(obligationId)).toHaveLength(0);
      });

      it('a successful payout is never touched again by retries, reconciliation or webhooks', async () => {
        const { creator, obligationId } = await withdrawable();
        await withdraw(obligationId, creator.profile.id);
        const [row] = await payoutRows(obligationId);
        await webhook(row.providerReference!, 'success');
        const paid = await payment(obligationId);

        verify.mockResolvedValue(record(row.providerReference!, 'success'));
        expect((await withdraw(obligationId, creator.profile.id)).status).toBe(
          'paid',
        );
        await payouts.reconcileProcessing();
        await webhook(row.providerReference!, 'success');

        const after = await payment(obligationId);
        expect(after.status).toBe('PAID');
        expect(after.paidAt).toEqual(paid.paidAt);
        expect(transfer).toHaveBeenCalledTimes(1);
        const rows = await payoutRows(obligationId);
        expect(rows).toHaveLength(1);
        expect(rows[0].status).toBe('SUCCEEDED');
      });
    });
  },
);
