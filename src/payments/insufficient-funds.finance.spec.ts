import { BadRequestException, ConflictException } from '@nestjs/common';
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
import { testNotifications } from '../test-support/notifications';
import { CommissionService } from './commission.service';
import { WalletService } from './wallet.service';

describeWithDb('Accepting without enough funds (real database)', () => {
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

  async function hire(balance: number, compensation: number) {
    const { owner, brand } = await createFundedBrand(prisma, balance);
    const creator = await createCreator(prisma);
    const { application } = await createApplication(prisma, {
      brandId: brand.id,
      creatorProfileId: creator.profile.id,
      rate: compensation,
    });
    return { owner, brand, application };
  }

  /** The refusal's response body, or fails if accept did not refuse for funds. */
  async function refusal(promise: Promise<unknown>) {
    const error = await promise.then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(BadRequestException);
    return (error as BadRequestException).getResponse() as {
      code: string;
      message: string;
      details: Record<string, unknown>;
    };
  }

  async function nothingReserved(
    brandId: string,
    applicationId: string,
    balance: number,
  ) {
    expect(await walletBalance(prisma, brandId)).toBe(balance);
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

  it('refuses when the compensation is covered but the platform fee is not', async () => {
    await commission.setGlobal(adminId, 12);
    const { owner, brand, application } = await hire(100_000, 100_000);

    const body = await refusal(selection.accept(owner.id, application.id));

    expect(body.code).toBe('INSUFFICIENT_FUNDS');
    expect(body.message).toBe(
      'Your available balance is ₦100,000, but accepting this creator requires ₦112,000, including the Woosh platform fee of ₦12,000 (12%). Please add ₦12,000 to your wallet to continue.',
    );
    expect(body.details).toEqual({
      currency: 'NGN',
      availableBalance: 100_000,
      creatorCompensation: 100_000,
      platformFee: 12_000,
      platformFeeRateBps: 1_200,
      totalRequired: 112_000,
      shortfall: 12_000,
    });
    await nothingReserved(brand.id, application.id, 100_000);
  });

  it('accepts when compensation and platform fee are both covered', async () => {
    await commission.setGlobal(adminId, 12);
    const { owner, brand, application } = await hire(112_000, 100_000);

    const accepted = await selection.accept(owner.id, application.id);

    expect(accepted.brandTotal).toBe(112_000);
    expect(await walletBalance(prisma, brand.id)).toBe(0);
  });

  it('reports the exact shortfall when neither is covered', async () => {
    await commission.setGlobal(adminId, 12);
    const { owner, brand, application } = await hire(30_000, 100_000);

    const body = await refusal(selection.accept(owner.id, application.id));

    expect(body.details).toMatchObject({
      totalRequired: 112_000,
      shortfall: 82_000,
    });
    expect(body.message).toContain(
      'Please add ₦82,000 to your wallet to continue.',
    );
    await nothingReserved(brand.id, application.id, 30_000);
  });

  it('follows a changed platform fee rate without any code change', async () => {
    await commission.setGlobal(adminId, 12);
    const { owner, application } = await hire(100_000, 100_000);
    await commission.setGlobal(adminId, 20);

    const body = await refusal(selection.accept(owner.id, application.id));

    expect(body.message).toBe(
      'Your available balance is ₦100,000, but accepting this creator requires ₦120,000, including the Woosh platform fee of ₦20,000 (20%). Please add ₦20,000 to your wallet to continue.',
    );
    expect(body.details).toMatchObject({
      platformFeeRateBps: 2_000,
      shortfall: 20_000,
    });
  });

  it('handles a 0% platform fee', async () => {
    const { owner, application } = await hire(90_000, 100_000);

    const body = await refusal(selection.accept(owner.id, application.id));

    expect(body.message).toBe(
      'Your available balance is ₦90,000, but accepting this creator requires ₦100,000, including the Woosh platform fee of ₦0 (0%). Please add ₦10,000 to your wallet to continue.',
    );
    expect(body.details).toMatchObject({
      platformFee: 0,
      totalRequired: 100_000,
      shortfall: 10_000,
    });
  });

  it('uses the platform fee rounding and is exact to the kobo', async () => {
    await commission.setGlobal(adminId, 7.5);
    // 333.33 × 7.5% = 24.99975 → ₦25.00; total ₦358.33
    const { owner, application } = await hire(300, 333.33);

    const body = await refusal(selection.accept(owner.id, application.id));

    expect(body.details).toMatchObject({
      platformFee: 25,
      totalRequired: 358.33,
      shortfall: 58.33,
    });
    expect(body.message).toContain('requires ₦358.33');
    expect(body.message).toContain('Please add ₦58.33');
  });

  it('a stale confirmed total is refused as stale, never with outdated amounts', async () => {
    await commission.setGlobal(adminId, 12);
    const { owner, application } = await hire(100_000, 100_000);
    await commission.setGlobal(adminId, 20);

    await expect(
      selection.accept(owner.id, application.id, {
        expectedTotal: 112_000,
        expectedCommissionRateBps: 1_200,
      }),
    ).rejects.toBeInstanceOf(ConflictException);
  });
});
