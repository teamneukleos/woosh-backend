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
import { initiateTransfer, verifyTransfer } from './paystack.client';
import { PayoutService } from './payout.service';
import { WalletService } from './wallet.service';

const transfer = initiateTransfer as jest.MockedFunction<
  typeof initiateTransfer
>;
const verify = verifyTransfer as jest.MockedFunction<typeof verifyTransfer>;
const FLAG = 'WOOSH_TEMP_IMMEDIATE_PAYOUT_RELEASE';
const HOLD_MS = 72 * 60 * 60 * 1000;
const COMPENSATION = 40_000;

describeWithDb(
  'Temporary immediate creator withdrawals (real database, mocked Paystack)',
  () => {
    let prisma: PrismaService;
    let selection: SelectionService;
    let deliverables: DeliverablesService;
    let payouts: PayoutService;
    let disputes: DisputesService;
    let commission: CommissionService;
    const original = process.env[FLAG];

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
      if (original === undefined) delete process.env[FLAG];
      else process.env[FLAG] = original;
      await prisma.$disconnect();
    });
    beforeEach(async () => {
      await resetDatabase(prisma);
      delete process.env[FLAG];
      transfer.mockReset();
      verify.mockReset();
      transfer.mockImplementation(async (input) => ({
        transfer_code: 'TRF_W',
        status: 'pending',
        reference: input.reference,
      }));
    });

    const on = () => {
      process.env[FLAG] = 'true';
    };
    const off = () => {
      delete process.env[FLAG];
    };

    /** A real accepted campaign with one submitted deliverable, at a 15% platform fee. */
    async function submittedWork(options: { payoutAccount?: boolean } = {}) {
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
      if (options.payoutAccount !== false) {
        await prisma.creatorPayoutAccount.create({
          data: {
            creatorProfileId: creator.profile.id,
            bankCode: '058',
            recipientCode: 'RCP_test',
            verifiedAt: new Date(),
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

    const payment = (id: string) =>
      prisma.paymentObligation.findUniqueOrThrow({ where: { id } });
    const payoutRows = (obligationId: string) =>
      prisma.ledgerTransaction.findMany({
        where: { obligationId, type: 'PAYOUT' },
        orderBy: { createdAt: 'asc' },
      });
    const earning = async (creatorProfileId: string) =>
      (await payouts.listCreatorEarnings(creatorProfileId))[0];
    const webhook = (reference: string, outcome: 'success' | 'failed') =>
      payouts.completeFromWebhook({
        reference,
        success: outcome === 'success',
        failureReason:
          outcome === 'failed' ? 'Bank rejected the transfer' : undefined,
        amountKobo: COMPENSATION * 100,
        currency: 'NGN',
      });

    describe('release timing', () => {
      it('flag ON: approving the final deliverable makes the earnings ready to withdraw at once', async () => {
        on();
        const { owner, creator, deliverableId, obligationId } =
          await submittedWork();
        const before = Date.now();

        await deliverables.approve(owner.id, deliverableId);

        const row = await payment(obligationId);
        expect(row.status).toBe('APPROVED');
        expect(row.availableAt!.getTime()).toBeGreaterThanOrEqual(
          before - 1000,
        );
        expect(row.availableAt!.getTime()).toBeLessThanOrEqual(Date.now());
        expect(await earning(creator.profile.id)).toMatchObject({
          stage: 'ready',
          canWithdraw: true,
        });
        // Approval itself never starts a transfer.
        expect(transfer).not.toHaveBeenCalled();
        expect(await payoutRows(obligationId)).toHaveLength(0);
      });

      it('flag OFF: the original 72-hour hold applies and nothing is withdrawable', async () => {
        off();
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
        await expect(
          payouts.initiatePayout({
            obligationId,
            creatorProfileId: creator.profile.id,
          }),
        ).rejects.toBeInstanceOf(ForbiddenException);
      });

      it('turning the flag on does not move release dates set under the 72-hour hold', async () => {
        off();
        const { owner, creator, deliverableId, obligationId } =
          await submittedWork();
        await deliverables.approve(owner.id, deliverableId);
        const scheduled = (await payment(obligationId)).availableAt!.getTime();

        on();
        expect((await payment(obligationId)).availableAt!.getTime()).toBe(
          scheduled,
        );
        expect(await earning(creator.profile.id)).toMatchObject({
          stage: 'pending',
          canWithdraw: false,
        });
        await expect(
          payouts.initiatePayout({
            obligationId,
            creatorProfileId: creator.profile.id,
          }),
        ).rejects.toThrow('The payout release window is still open.');
      });

      it('flag OFF: released earnings still show as processing, exactly as before', async () => {
        off();
        const { owner, creator, deliverableId, obligationId } =
          await submittedWork();
        await deliverables.approve(owner.id, deliverableId);
        await prisma.paymentObligation.update({
          where: { id: obligationId },
          data: { availableAt: new Date(Date.now() - 60_000) },
        });
        expect(await earning(creator.profile.id)).toMatchObject({
          stage: 'processing',
          canWithdraw: false,
        });
      });
    });

    describe('creator withdrawal', () => {
      it('pays exactly the compensation (platform fee unchanged) and is Paid only after Paystack confirms', async () => {
        on();
        const { owner, brand, creator, deliverableId, obligationId } =
          await submittedWork();
        await deliverables.approve(owner.id, deliverableId);

        const result = await payouts.initiatePayout({
          obligationId,
          creatorProfileId: creator.profile.id,
        });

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
        expect(Number(row.platformFee)).toBe(6_000); // 15% of 40,000, unchanged
        expect(await walletBalance(prisma, brand.id)).toBe(100_000 - 46_000);
        expect(await earning(creator.profile.id)).toMatchObject({
          stage: 'processing',
          canWithdraw: false,
        });

        const [attempt] = await payoutRows(obligationId);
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

      it('duplicate and concurrent withdraw requests create exactly one Paystack transfer', async () => {
        on();
        const { owner, creator, deliverableId, obligationId } =
          await submittedWork();
        await deliverables.approve(owner.id, deliverableId);

        await Promise.allSettled([
          payouts.initiatePayout({
            obligationId,
            creatorProfileId: creator.profile.id,
          }),
          payouts.initiatePayout({
            obligationId,
            creatorProfileId: creator.profile.id,
          }),
          payouts.initiatePayout({
            obligationId,
            creatorProfileId: creator.profile.id,
          }),
        ]);
        await payouts.initiatePayout({
          obligationId,
          creatorProfileId: creator.profile.id,
        });

        expect(transfer).toHaveBeenCalledTimes(1);
        expect(await payoutRows(obligationId)).toHaveLength(1);
      });

      it('a failed transfer is never Paid and waits for the existing admin recovery', async () => {
        on();
        const { admin, owner, creator, deliverableId, obligationId } =
          await submittedWork();
        await deliverables.approve(owner.id, deliverableId);
        await payouts.initiatePayout({
          obligationId,
          creatorProfileId: creator.profile.id,
        });
        const [attempt] = await payoutRows(obligationId);

        await webhook(attempt.providerReference!, 'failed');

        expect((await payment(obligationId)).status).toBe('FAILED');
        expect(await earning(creator.profile.id)).toMatchObject({
          stage: 'attention',
          canWithdraw: false,
        });
        await expect(
          payouts.initiatePayout({
            obligationId,
            creatorProfileId: creator.profile.id,
          }),
        ).rejects.toThrow(/manual recovery/i);
        expect(transfer).toHaveBeenCalledTimes(1);

        // Admin authorises one new attempt; the creator's withdrawal then uses it.
        verify.mockResolvedValue({
          reference: attempt.providerReference!,
          status: 'failed',
          amount: COMPENSATION * 100,
          currency: 'NGN',
        });
        await payouts.authorizeRecoveryAttempt({
          obligationId,
          adminUserId: admin.id,
          reason: 'Creator fixed their bank details',
        });
        expect(await earning(creator.profile.id)).toMatchObject({
          canWithdraw: true,
        });
        await payouts.initiatePayout({
          obligationId,
          creatorProfileId: creator.profile.id,
        });
        const rows = await payoutRows(obligationId);
        expect(rows).toHaveLength(2);
        expect(rows[1].providerReference).not.toBe(attempt.providerReference);
        expect(transfer).toHaveBeenCalledTimes(2);
      });

      it('only the creator who owns the payment can withdraw it', async () => {
        on();
        const { owner, deliverableId, obligationId } = await submittedWork();
        await deliverables.approve(owner.id, deliverableId);
        const other = await createCreator(prisma);

        await expect(
          payouts.initiatePayout({
            obligationId,
            creatorProfileId: other.profile.id,
          }),
        ).rejects.toThrow('You can only withdraw your own earnings.');
        expect(transfer).not.toHaveBeenCalled();
      });

      it('unapproved work cannot be withdrawn', async () => {
        on();
        const { creator, obligationId } = await submittedWork();

        expect(await earning(creator.profile.id)).toMatchObject({
          stage: 'reserved',
          canWithdraw: false,
        });
        await expect(
          payouts.initiatePayout({
            obligationId,
            creatorProfileId: creator.profile.id,
          }),
        ).rejects.toThrow('Cannot payout from status COMMITTED.');
        expect(transfer).not.toHaveBeenCalled();
      });

      it('a disputed payment cannot be withdrawn', async () => {
        on();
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

        expect(await earning(creator.profile.id)).toMatchObject({
          stage: 'attention',
          canWithdraw: false,
        });
        await expect(
          payouts.initiatePayout({
            obligationId,
            creatorProfileId: creator.profile.id,
          }),
        ).rejects.toThrow('Cannot payout from status DISPUTED.');
        expect(transfer).not.toHaveBeenCalled();
      });

      it('a reversed payment cannot be withdrawn', async () => {
        on();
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
          payouts.initiatePayout({
            obligationId,
            creatorProfileId: creator.profile.id,
          }),
        ).rejects.toThrow('Cannot payout from status REVERSED.');
        expect(transfer).not.toHaveBeenCalled();
      });

      it('needs a verified payout account', async () => {
        on();
        const { owner, creator, deliverableId, obligationId } =
          await submittedWork({
            payoutAccount: false,
          });
        await deliverables.approve(owner.id, deliverableId);

        expect(await earning(creator.profile.id)).toMatchObject({
          stage: 'ready',
          canWithdraw: false,
        });
        await expect(
          payouts.initiatePayout({
            obligationId,
            creatorProfileId: creator.profile.id,
          }),
        ).rejects.toThrow(/payout bank account/);
        expect(transfer).not.toHaveBeenCalled();
      });
    });

    describe('automatic and brand releases while testing', () => {
      it('the scheduled release sends nothing, but reconciliation keeps running', async () => {
        on();
        const { owner, deliverableId, obligationId } = await submittedWork();
        await deliverables.approve(owner.id, deliverableId);

        const released = await payouts.processAutomaticReleases(
          new Date(Date.now() + 2 * HOLD_MS),
        );
        const reconciled = await payouts.reconcileProcessing();

        expect(released).toMatchObject({ queued: 0, paused: true });
        expect(typeof reconciled.checked).toBe('number');
        expect(transfer).not.toHaveBeenCalled();
        expect((await payment(obligationId)).status).toBe('APPROVED');
      });

      it('brand releases are refused, and resume when the flag is off', async () => {
        on();
        const { owner, deliverableId, obligationId } = await submittedWork();
        await deliverables.approve(owner.id, deliverableId);

        await expect(
          payouts.initiatePayout({ obligationId, actorUserId: owner.id }),
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(transfer).not.toHaveBeenCalled();

        off();
        await payouts.initiatePayout({ obligationId, actorUserId: owner.id });
        expect(transfer).toHaveBeenCalledTimes(1);
      });

      it('flag OFF: the scheduled release runs exactly as before', async () => {
        off();
        const { owner, deliverableId, obligationId } = await submittedWork();
        await deliverables.approve(owner.id, deliverableId);
        // The 72-hour hold has passed.
        await prisma.paymentObligation.update({
          where: { id: obligationId },
          data: { availableAt: new Date(Date.now() - 60_000) },
        });

        const released = await payouts.processAutomaticReleases();

        expect(released).toEqual({
          queued: 1,
          missingAccount: 0,
          failed: 0,
          manualRecovery: 0,
        });
        expect(transfer).toHaveBeenCalledTimes(1);
        expect((await payment(obligationId)).status).toBe('PROCESSING');
      });
    });
  },
);
