/* eslint-disable @typescript-eslint/require-await -- async mock implementations model Paystack calls */
jest.mock('./paystack.client', () => ({
  ...jest.requireActual<object>('./paystack.client'),
  paystackConfigured: jest.fn(() => true),
  initiateTransfer: jest.fn(),
  verifyTransfer: jest.fn(),
}));

import { ForbiddenException } from '@nestjs/common';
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
} from '../test-support/finance-db';
import { CommissionService } from './commission.service';
import { DocumentsService } from './documents.service';
import { initiateTransfer, verifyTransfer } from './paystack.client';
import { PayoutService } from './payout.service';
import { WalletService } from './wallet.service';

const transfer = initiateTransfer as jest.MockedFunction<
  typeof initiateTransfer
>;
const verify = verifyTransfer as jest.MockedFunction<typeof verifyTransfer>;

const COMPENSATION = 500_000;
/** Default WOOSH_ACCEPT_RATE_THRESHOLD. */
const MANAGER_THRESHOLD = 500_000;

/** Every key anywhere in a JSON-like value (to prove a field is absent at any depth). */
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

describeWithDb(
  'Commission visibility and approval limits (real database, mocked Paystack)',
  () => {
    let prisma: PrismaService;
    let wallets: WalletService;
    let selection: SelectionService;
    let payouts: PayoutService;
    let documents: DocumentsService;
    let commission: CommissionService;

    beforeAll(async () => {
      prisma = createTestPrisma();
      await prisma.$connect();
      const workspace = new WorkspaceService(prisma);
      const notifications = testNotifications(prisma);
      wallets = new WalletService(prisma, workspace, notifications);
      selection = new SelectionService(
        prisma,
        workspace,
        wallets,
        notifications,
      );
      payouts = new PayoutService(prisma, workspace, notifications);
      documents = new DocumentsService(prisma, workspace);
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

    /** A hire at 15% commission, paid out and receipted. */
    async function paidHire() {
      await setRate(15);
      const { owner, brand } = await createFundedBrand(prisma, 575_000);
      const creator = await createCreator(prisma);
      const { application } = await createApplication(prisma, {
        brandId: brand.id,
        creatorProfileId: creator.profile.id,
        rate: COMPENSATION,
      });
      await selection.accept(owner.id, application.id);
      const obligation = await prisma.paymentObligation.findFirstOrThrow();
      await prisma.$transaction((tx) =>
        wallets.approveOnDeliverableApprove(
          tx,
          obligation.campaignParticipantId,
          owner.id,
        ),
      );
      await prisma.paymentObligation.update({
        where: { id: obligation.id },
        data: { availableAt: new Date(Date.now() - 60_000) },
      });
      await prisma.creatorPayoutAccount.create({
        data: {
          creatorProfileId: creator.profile.id,
          bankCode: '058',
          recipientCode: 'RCP_test',
          verifiedAt: new Date(),
        },
      });
      await payouts.initiatePayout({
        obligationId: obligation.id,
        actorUserId: owner.id,
      });
      const attempt = await prisma.ledgerTransaction.findFirstOrThrow({
        where: { obligationId: obligation.id, type: 'PAYOUT' },
      });
      await payouts.completeFromWebhook({
        reference: attempt.providerReference!,
        success: true,
        amountKobo: COMPENSATION * 100,
        currency: 'NGN',
      });
      return { owner, brand, creator, obligationId: obligation.id };
    }

    describe('creator-facing API responses', () => {
      it('earnings and payment details show compensation and payouts only', async () => {
        const { owner, creator, obligationId } = await paidHire();

        const earnings = await payouts.listCreatorEarnings(creator.profile.id);
        const detail = await payouts.getForActor(obligationId, creator.user.id);

        for (const view of [earnings[0], detail]) {
          expect(allKeys(view).has('platformFee')).toBe(false);
          expect(allKeys(view).has('platformFeeRateBps')).toBe(false);
          expect(allKeys(view).has('brandBreakdown')).toBe(false);
          expect(view.grossAmount).toBe(COMPENSATION);
          expect(view.netAmount).toBe(COMPENSATION);
          // Reservation (575,000) and commission rows are not the creator's.
          expect(view.transactions?.map((row) => row.type)).toEqual(['PAYOUT']);
          expect(view.transactions?.[0].amount).toBe(COMPENSATION);
          expect(JSON.stringify(view)).not.toContain('75000');
          expect(JSON.stringify(view)).not.toContain('575000');
        }

        // The brand still sees the full picture.
        const brandView = await payouts.getForActor(obligationId, owner.id);
        expect(brandView).toMatchObject({ platformFee: 75_000 });
        // Commission rows are internal revenue records; the brand sees the commission in
        // its breakdown instead of as a second ledger line.
        expect(brandView.transactions?.map((row) => row.type).sort()).toEqual([
          'ADJUSTMENT',
          'PAYOUT',
        ]);
      });

      it('documents and statements never carry the commission for the creator', async () => {
        const { owner, brand, creator } = await paidHire();
        const now = new Date();
        // A statement generated before Stage 2 stored a per-line fee.
        await prisma.financialDocument.create({
          data: {
            documentNumber: 'WO-STMT-LEGACY',
            type: 'CREATOR_STATEMENT',
            creatorProfileId: creator.profile.id,
            currency: 'NGN',
            grossAmount: 100_000,
            feeAmount: 0,
            netAmount: 100_000,
            dedupeKey: 'statement:legacy',
            snapshot: {
              lines: [
                { campaign: 'Old', gross: 100_000, fee: 0, net: 100_000 },
              ],
            },
          },
        });

        const statement = await documents.createCreatorStatement(
          creator.profile.id,
          now.getUTCFullYear(),
          now.getUTCMonth() + 1,
        );
        const listed = await documents.listCreator(creator.profile.id);
        const receipt = listed.find((row) => row.type === 'BRAND_RECEIPT')!;
        const creatorReceipt = await documents.getForActor(
          receipt.id,
          creator.user.id,
        );
        const creatorPdf = await documents.pdfForActor(
          receipt.id,
          creator.user.id,
        );

        for (const view of [statement, ...listed, creatorReceipt]) {
          for (const key of ['feeAmount', 'fee', 'feeRateBps', 'brandTotal']) {
            expect(allKeys(view).has(key)).toBe(false);
          }
          if (view.documentNumber !== 'WO-STMT-LEGACY') {
            expect(view.grossAmount).toBe(COMPENSATION);
            expect(view.netAmount).toBe(COMPENSATION);
          }
        }
        expect(JSON.stringify(listed)).not.toContain('575000');
        expect(Buffer.from(creatorPdf.bytes).subarray(0, 4).toString()).toBe(
          '%PDF',
        );
        // The stored statement records no fee either.
        const stored = await prisma.financialDocument.findFirstOrThrow({
          where: { type: 'CREATOR_STATEMENT' },
        });
        expect(Number(stored.feeAmount)).toBe(0);

        // The brand's own receipt keeps the commission.
        const brandReceipt = await documents.getForActor(receipt.id, owner.id);
        expect(brandReceipt).toMatchObject({
          feeAmount: 75_000,
          feeRateBps: 1_500,
          brandTotal: 575_000,
        });
        const [listedForBrand] = await documents.listBrand(owner.id, brand.id);
        expect(listedForBrand).toMatchObject({
          feeRateBps: 1_500,
          brandTotal: 575_000,
        });
        // A receipt whose payment link was removed shows no rate rather than a guess.
        await prisma.financialDocument.update({
          where: { id: receipt.id },
          data: { obligationId: null },
        });
        expect(await documents.getForActor(receipt.id, owner.id)).toMatchObject(
          {
            feeAmount: 75_000,
            feeRateBps: null,
            brandTotal: 575_000,
          },
        );
      });
    });

    describe('manager approval threshold', () => {
      async function brandWithManager(balance: number) {
        const funded = await createFundedBrand(prisma, balance);
        const manager = await prisma.user.create({
          data: {
            email: `manager-${Date.now()}-${Math.random()}@test.woosh`,
            status: 'ACTIVE',
            emailVerified: new Date(),
          },
        });
        await prisma.membership.create({
          data: {
            organisationId: funded.organisation.id,
            userId: manager.id,
            role: 'MANAGER',
          },
        });
        await prisma.brandMembership.create({
          data: {
            brandId: funded.brand.id,
            userId: manager.id,
            role: 'MANAGER',
          },
        });
        return { ...funded, manager };
      }

      async function applicationFor(brandId: string, rate: number) {
        const creator = await createCreator(prisma);
        return createApplication(prisma, {
          brandId,
          creatorProfileId: creator.profile.id,
          rate,
        });
      }

      it('at 0% the limit behaves exactly as before (compensation = total)', async () => {
        const { brand, manager } = await brandWithManager(2_000_000);
        const atLimit = await applicationFor(brand.id, MANAGER_THRESHOLD);
        const over = await applicationFor(brand.id, MANAGER_THRESHOLD + 1);

        await selection.accept(manager.id, atLimit.application.id);
        await expect(
          selection.accept(manager.id, over.application.id),
        ).rejects.toThrow('exceeds manager threshold');
      });

      it('counts the commission: a manager cannot accept when compensation + commission exceeds it', async () => {
        await setRate(10);
        const { owner, brand, manager } = await brandWithManager(2_000_000);
        // 480,000 + 48,000 commission = 528,000 > 500,000
        const { application } = await applicationFor(brand.id, 480_000);

        await expect(
          selection.accept(manager.id, application.id),
        ).rejects.toThrow(
          'Total ₦528,000 (₦480,000 creator compensation + ₦48,000 Woosh platform fee) exceeds manager threshold ₦500,000',
        );
        expect(await prisma.paymentObligation.count()).toBe(0);
        expect(await prisma.campaign.count()).toBe(0);
        expect(
          (
            await prisma.application.findUniqueOrThrow({
              where: { id: application.id },
            })
          ).status,
        ).toBe('APPLIED');

        // An owner (payments.approve) may accept the same hire.
        await selection.accept(owner.id, application.id);
        expect(await walletBalance(prisma, brand.id)).toBe(2_000_000 - 528_000);
      });

      it('a manager may still accept hires whose total is within the limit', async () => {
        await setRate(10);
        const { brand, manager } = await brandWithManager(2_000_000);
        // 450,000 + 45,000 = 495,000
        const { application } = await applicationFor(brand.id, 450_000);

        await selection.accept(manager.id, application.id);
        expect(await walletBalance(prisma, brand.id)).toBe(2_000_000 - 495_000);
      });

      it('the commitment re-checks the limit against the exact snapshotted total', async () => {
        await setRate(10);
        const { brand, manager } = await brandWithManager(2_000_000);
        const { application } = await applicationFor(brand.id, 480_000);
        await prisma.application.update({
          where: { id: application.id },
          data: { status: 'ACCEPTED' },
        });
        const campaign = await prisma.campaign.create({
          data: { briefId: application.briefId, brandId: brand.id, title: 'T' },
        });
        const participant = await prisma.campaignParticipant.create({
          data: {
            campaignId: campaign.id,
            creatorProfileId: application.creatorProfileId,
            agreedRate: 480_000,
          },
        });

        await expect(
          wallets.commitOnAccept({
            brandId: brand.id,
            campaignParticipantId: participant.id,
            gross: 480_000,
            currency: 'NGN',
            actorUserId: manager.id,
            approvalLimit: MANAGER_THRESHOLD,
          }),
        ).rejects.toBeInstanceOf(ForbiddenException);
        expect(await prisma.paymentObligation.count()).toBe(0);
        expect(await walletBalance(prisma, brand.id)).toBe(2_000_000);
      });
    });
  },
);
