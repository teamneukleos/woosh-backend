jest.mock('@nestjs/schedule', () => ({
  Cron: () => () => undefined,
  CronExpression: { EVERY_MINUTE: '* * * * *', EVERY_HOUR: '0 * * * *' },
}));

import { hashToken } from '../common/crypto/tokens';
import { issueClaimToken } from '../creator/claim-link';
import { AdminOpsService } from './admin.service';
import { OUTREACH_AUDIT_ACTION } from './outreach';

/** Admin outreach queue actions, with Prisma mocked. Nothing is sent anywhere. */
describe('AdminOpsService outreach', () => {
  const original = { ...process.env };
  beforeAll(() => {
    process.env.JWT_ACCESS_SECRET = 'test-jwt-secret';
  });
  afterAll(() => {
    process.env = original;
  });

  function setup(opts: {
    invitation?: Record<string, unknown> | null;
    interest?: Record<string, unknown> | null;
    rows?: unknown[];
    events?: unknown[];
  }) {
    const prisma = {
      briefInvitation: {
        findUnique: jest.fn().mockResolvedValue(opts.invitation ?? null),
        findMany: jest.fn().mockResolvedValue(opts.rows ?? []),
      },
      brandInterest: {
        findMany: jest
          .fn()
          .mockResolvedValue(opts.interest ? [opts.interest] : []),
        update: jest.fn().mockResolvedValue({}),
      },
      auditEvent: {
        create: jest.fn().mockResolvedValue({}),
        findMany: jest.fn().mockResolvedValue(opts.events ?? []),
      },
    };
    const workspace = { requirePlatformAdmin: jest.fn().mockResolvedValue({}) };
    const mail = {
      frontendUrl: (path: string) => `https://app.woosh.test${path}`,
    };
    const service = new AdminOpsService(
      prisma as never,
      workspace as never,
      {} as never,
      mail as never,
    );
    return { service, prisma, workspace };
  }

  const pendingInvite = {
    id: 'inv_1',
    prospectId: 'prospect_1',
    creatorProfileId: null,
    brief: { brandId: 'brand_1' },
    prospect: { status: 'CLAIM_PENDING', contactEmail: null },
  };

  it('records contacted only from an explicit admin confirmation', async () => {
    const { service, prisma, workspace } = setup({
      invitation: pendingInvite,
      events: [
        {
          targetId: 'inv_1',
          action: OUTREACH_AUDIT_ACTION,
          after: { state: 'CONTACTED', channel: 'INSTAGRAM_DM', note: null },
          createdAt: new Date(),
          actor: { name: 'Ops', email: 'ops@woosh.test' },
        },
      ],
    });
    const result = await service.updateInviteOutreach('admin_1', 'inv_1', {
      contacted: true,
      channel: 'INSTAGRAM_DM',
    });
    expect(workspace.requirePlatformAdmin).toHaveBeenCalledWith('admin_1');
    expect(prisma.auditEvent.create).toHaveBeenCalledWith({
      data: {
        actorId: 'admin_1',
        action: OUTREACH_AUDIT_ACTION,
        targetType: 'BriefInvitation',
        targetId: 'inv_1',
        after: { state: 'CONTACTED', channel: 'INSTAGRAM_DM', note: null },
      },
    });
    expect(result.state).toBe('CONTACTED');
  });

  it('requires a channel when marking contacted', async () => {
    const { service, prisma } = setup({ invitation: pendingInvite });
    await expect(
      service.updateInviteOutreach('admin_1', 'inv_1', { contacted: true }),
    ).rejects.toThrow('Choose how you contacted');
    expect(prisma.auditEvent.create).not.toHaveBeenCalled();
  });

  it('refuses outreach updates once the creator has claimed', async () => {
    const { service } = setup({
      invitation: { ...pendingInvite, creatorProfileId: 'profile_1' },
    });
    await expect(
      service.updateInviteOutreach('admin_1', 'inv_1', {
        contacted: true,
        channel: 'TEXT',
      }),
    ).rejects.toThrow('already claimed');
  });

  it('never replaces a claim link that still works', async () => {
    const live = issueClaimToken('brand_1', 'prospect_1');
    const { service, prisma } = setup({
      invitation: pendingInvite,
      interest: {
        id: 'interest_1',
        brandId: 'brand_1',
        prospectId: 'prospect_1',
        claimToken: live.hash,
        claimTokenExpiresAt: live.expiresAt,
        status: 'INVITED',
      },
    });
    await expect(
      service.renewInviteClaimLink('admin_1', 'inv_1'),
    ).rejects.toThrow('still works');
    expect(prisma.brandInterest.update).not.toHaveBeenCalled();
  });

  it('will not replace an older link that may be in an email inbox', async () => {
    const { service, prisma } = setup({
      invitation: {
        ...pendingInvite,
        prospect: { status: 'CLAIM_PENDING', contactEmail: 'ada@creator.test' },
      },
      interest: {
        id: 'interest_1',
        brandId: 'brand_1',
        prospectId: 'prospect_1',
        claimToken: hashToken('c'.repeat(64)),
        claimTokenExpiresAt: new Date(Date.now() + 86_400_000),
        status: 'INVITED',
      },
    });
    await expect(
      service.renewInviteClaimLink('admin_1', 'inv_1'),
    ).rejects.toThrow();
    expect(prisma.brandInterest.update).not.toHaveBeenCalled();
  });

  it('issues a shareable link for an expired invite without logging the token', async () => {
    const expired = issueClaimToken(
      'brand_1',
      'prospect_1',
      new Date('2026-01-01T00:00:00Z'),
    );
    const { service, prisma } = setup({
      invitation: pendingInvite,
      interest: {
        id: 'interest_1',
        brandId: 'brand_1',
        prospectId: 'prospect_1',
        claimToken: expired.hash,
        claimTokenExpiresAt: expired.expiresAt,
        status: 'INVITED',
      },
    });
    const link = await service.renewInviteClaimLink('admin_1', 'inv_1');
    const raw = /\/claim\/([0-9a-f]{64})$/.exec(link.url)?.[1];
    expect(raw).toBeDefined();
    const update = prisma.brandInterest.update.mock.calls[0][0];
    expect(update.where).toEqual({ id: 'interest_1' });
    expect(update.data.claimToken).toBe(hashToken(raw!));
    expect(JSON.stringify(prisma.auditEvent.create.mock.calls)).not.toContain(
      raw,
    );
  });

  it('lists the claim link and contact details for awaiting invites first', async () => {
    const live = issueClaimToken('brand_1', 'prospect_1');
    const brief = {
      id: 'brief_1',
      title: 'Lagos launch',
      status: 'OPEN',
      distribution: 'INVITE_ONLY',
      brand: {
        id: 'brand_1',
        name: 'Acme',
        organisation: { publicName: 'Acme', type: 'BRAND' },
      },
    };
    const { service } = setup({
      interest: {
        id: 'interest_1',
        brandId: 'brand_1',
        prospectId: 'prospect_1',
        claimToken: live.hash,
        claimTokenExpiresAt: live.expiresAt,
        status: 'INVITED',
      },
      rows: [
        {
          id: 'inv_claimed',
          status: 'SENT',
          message: null,
          createdAt: new Date(),
          viewedAt: null,
          creatorProfileId: 'profile_9',
          prospectId: null,
          brief,
          creator: { id: 'profile_9', displayName: 'Bola', socialAccounts: [] },
          prospect: null,
        },
        {
          id: 'inv_1',
          status: 'SENT',
          message: 'Love your reels',
          createdAt: new Date(),
          viewedAt: null,
          creatorProfileId: null,
          prospectId: 'prospect_1',
          brief,
          creator: null,
          prospect: {
            id: 'prospect_1',
            handle: 'ada.creates',
            displayName: 'Ada',
            channel: 'INSTAGRAM',
            status: 'CLAIM_PENDING',
            contactEmail: null,
            contactPhone: '+234 800 000 0000',
            website: null,
          },
        },
      ],
    });
    const rows = await service.listBriefInvites('admin_1');
    expect(rows[0].id).toBe('inv_1');
    expect(rows[0]).toMatchObject({
      needsManualOutreach: true,
      outreach: { state: 'AWAITING_OUTREACH', reason: 'NO_EMAIL' },
      claimLink: {
        state: 'READY',
        url: `https://app.woosh.test/claim/${live.raw}`,
      },
      contactPhone: '+234 800 000 0000',
      profileUrl: 'https://www.instagram.com/ada.creates/',
    });
    expect(rows[1]).toMatchObject({
      id: 'inv_claimed',
      outreach: null,
      claimLink: null,
    });
  });
});
