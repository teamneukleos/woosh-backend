/* eslint-disable @typescript-eslint/require-await -- async mock implementations model Paystack calls */
jest.mock('../payments/paystack.client', () => ({
  ...jest.requireActual<object>('../payments/paystack.client'),
  paystackConfigured: jest.fn(() => true),
  initiateTransfer: jest.fn(async (input: { reference: string }) => ({
    transfer_code: 'TRF',
    status: 'pending',
    reference: input.reference,
  })),
  verifyTransfer: jest.fn(),
}));

import { SelectionService } from '../marketplace/selection.service';
import { WorkspaceService } from '../organisation/workspace.service';
import { CommissionService } from '../payments/commission.service';
import { PayoutService } from '../payments/payout.service';
import { WalletService } from '../payments/wallet.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  createApplication,
  createCreator,
  createFundedBrand,
  createTestPrisma,
  describeWithDb,
  resetDatabase,
} from '../test-support/finance-db';
import { testNotifications } from '../test-support/notifications';
import { DataExportService } from './data-export.service';

function allKeys(value: unknown, keys = new Set<string>()) {
  if (Array.isArray(value)) value.forEach((item) => allKeys(item, keys));
  else if (value && typeof value === 'object') {
    for (const [key, inner] of Object.entries(value)) {
      keys.add(key);
      allKeys(inner, keys);
    }
  }
  return keys;
}

describeWithDb('Data export never gives creators the commission', () => {
  let prisma: PrismaService;
  let exports: DataExportService;
  let selection: SelectionService;
  let wallets: WalletService;
  let payouts: PayoutService;
  let commission: CommissionService;

  beforeAll(async () => {
    prisma = createTestPrisma();
    await prisma.$connect();
    const workspace = new WorkspaceService(prisma);
    const notifications = testNotifications(prisma);
    wallets = new WalletService(prisma, workspace, notifications);
    selection = new SelectionService(prisma, workspace, wallets, notifications);
    payouts = new PayoutService(prisma, workspace, notifications);
    commission = new CommissionService(prisma, workspace);
    exports = new DataExportService(prisma);
  });
  afterAll(() => prisma.$disconnect());
  beforeEach(() => resetDatabase(prisma));

  it('exports compensation and payouts to the creator, and the full record to the brand', async () => {
    const admin = await prisma.user.create({
      data: {
        email: `admin-${Date.now()}@test.woosh`,
        status: 'ACTIVE',
        emailVerified: new Date(),
        isPlatformAdmin: true,
      },
    });
    await commission.setGlobal(admin.id, 15);
    const { owner, brand } = await createFundedBrand(prisma, 575_000);
    const creator = await createCreator(prisma);
    const { application } = await createApplication(prisma, {
      brandId: brand.id,
      creatorProfileId: creator.profile.id,
      rate: 500_000,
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
      where: { type: 'PAYOUT' },
    });
    await payouts.completeFromWebhook({
      reference: attempt.providerReference!,
      success: true,
      amountKobo: 50_000_000,
      currency: 'NGN',
    });
    // The brand receipt names the creator, so it is in the creator's export.
    expect(
      await prisma.financialDocument.count({
        where: { creatorProfileId: creator.profile.id, type: 'BRAND_RECEIPT' },
      }),
    ).toBe(1);

    const creatorExport = await exports.build(creator.user.id);
    const keys = allKeys(creatorExport);
    for (const key of ['platformFee', 'platformFeeRateBps', 'feeAmount']) {
      expect(keys.has(key)).toBe(false);
    }
    const json = JSON.stringify(creatorExport);
    expect(json).not.toContain('75000');
    expect(json).not.toContain('575000');
    expect(json).not.toMatch(/"type":"(FEE|ADJUSTMENT|REFUND)"/);
    expect(json).toContain('"type":"PAYOUT"');
    expect(json).toContain('"grossAmount":500000');

    // The brand owner (data.export) still gets the full financial record.
    const brandExport = JSON.stringify(await exports.build(owner.id));
    expect(brandExport).toContain('"platformFee":75000');
    expect(brandExport).toContain('"type":"FEE"');
  });
});
