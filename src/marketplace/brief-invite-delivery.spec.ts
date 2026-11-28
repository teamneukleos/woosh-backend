// @nestjs/schedule ships ESM that ts-jest does not transform; the cron decorator is
// irrelevant to these tests.
jest.mock('@nestjs/schedule', () => ({
  Cron: () => () => undefined,
  CronExpression: { EVERY_MINUTE: '* * * * *', EVERY_HOUR: '0 * * * *' },
}));

import { hashToken } from '../common/crypto/tokens';
import { issueClaimToken } from '../creator/claim-link';
import { BriefsService } from './briefs.service';
import { EMAIL_AUDIT_ACTION } from './outreach';

/**
 * BriefsService.invite for unclaimed prospects, with Prisma and Resend mocked.
 * Nothing here touches a database or sends email.
 */
describe('BriefsService.invite → unclaimed prospect delivery', () => {
  const original = { ...process.env };
  beforeAll(() => {
    process.env.JWT_ACCESS_SECRET = 'test-jwt-secret';
  });
  afterAll(() => {
    process.env = original;
  });

  const brief = {
    id: 'brief_1',
    brandId: 'brand_1',
    title: 'Lagos launch',
    description: 'Two reels for the Lagos launch.',
    brand: { id: 'brand_1', name: 'Acme' },
  };

  function setup(opts: {
    contactEmail?: string | null;
    openInterest?: Record<string, unknown> | null;
    send?: { id: string; provider: 'resend' | 'console' | 'error' };
  }) {
    const prisma = {
      brief: { findUnique: jest.fn().mockResolvedValue(brief) },
      creatorProspect: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'prospect_1',
          handle: 'ada.creates',
          status: 'UNCLAIMED',
          claimedProfileId: null,
          contactEmail: opts.contactEmail ?? null,
        }),
        update: jest.fn().mockResolvedValue({}),
      },
      briefInvitation: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({
          id: 'inv_1',
          briefId: 'brief_1',
          prospectId: 'prospect_1',
          creatorProfileId: null,
          status: 'SENT',
        }),
        update: jest.fn(),
      },
      brandInterest: {
        findFirst: jest.fn().mockResolvedValue(opts.openInterest ?? null),
        create: jest.fn().mockResolvedValue({}),
        update: jest.fn().mockResolvedValue({}),
      },
      auditEvent: { create: jest.fn().mockResolvedValue({}) },
    };
    const mail = {
      frontendUrl: (path: string) => `https://app.woosh.test${path}`,
      sendBestEffort: jest
        .fn()
        .mockResolvedValue(opts.send ?? { id: 're_123', provider: 'resend' }),
    };
    const workspace = {
      requireBrandPermission: jest.fn().mockResolvedValue({}),
    };
    const service = new BriefsService(
      prisma as never,
      workspace as never,
      mail as never,
      { create: jest.fn() } as never,
    );
    return { service, prisma, mail };
  }

  const invite = (service: BriefsService) =>
    service.invite('user_1', 'brief_1', { prospectId: 'prospect_1' });

  it('queues email-less creators for admin outreach and sends nothing', async () => {
    const { service, prisma, mail } = setup({ contactEmail: null });
    const result = await invite(service);

    expect(result.delivery).toEqual({
      channel: 'ADMIN_OUTREACH',
      status: 'pending',
    });
    expect(result.status).toBe('SENT');
    expect(mail.sendBestEffort).not.toHaveBeenCalled();
    const created = prisma.brandInterest.create.mock.calls[0][0].data;
    expect(created.status).toBe('INVITED');
    expect(created.claimToken).toMatch(/^[0-9a-f]{64}$/);
    // No raw token or link in the audit trail.
    const audits = JSON.stringify(prisma.auditEvent.create.mock.calls);
    expect(audits).not.toContain('/claim/');
  });

  it('reports sent only when Resend accepts the email, with a working link', async () => {
    const { service, prisma, mail } = setup({
      contactEmail: 'ada@creator.test',
    });
    const result = await invite(service);

    expect(result.delivery).toEqual({ channel: 'EMAIL', status: 'sent' });
    const payload = mail.sendBestEffort.mock.calls[0][0];
    expect(payload.to).toBe('ada@creator.test');
    const raw = /\/claim\/([0-9a-f]{64})/.exec(payload.text)?.[1];
    expect(raw).toBeDefined();
    expect(hashToken(raw!)).toBe(
      prisma.brandInterest.create.mock.calls[0][0].data.claimToken,
    );
    expect(prisma.auditEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: EMAIL_AUDIT_ACTION,
        targetId: 'inv_1',
        after: { result: 'sent', providerId: 're_123' },
      }),
    });
  });

  it('returns an honest failure when Resend rejects the email', async () => {
    const { service, prisma } = setup({
      contactEmail: 'ada@creator.test',
      send: { id: 'failed', provider: 'error' },
    });
    const result = await invite(service);
    expect(result.delivery).toEqual({ channel: 'EMAIL', status: 'failed' });
    expect(prisma.auditEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ after: { result: 'failed' } }),
    });
  });

  it('does not count the console stub as sent', async () => {
    const { service } = setup({
      contactEmail: 'ada@creator.test',
      send: { id: 'stub', provider: 'console' },
    });
    expect((await invite(service)).delivery).toEqual({
      channel: 'EMAIL',
      status: 'not_configured',
    });
  });

  it('keeps a working claim link when the brand invites again', async () => {
    const existing = issueClaimToken('brand_1', 'prospect_1');
    const { service, prisma, mail } = setup({
      contactEmail: 'ada@creator.test',
      openInterest: {
        id: 'interest_1',
        brandId: 'brand_1',
        prospectId: 'prospect_1',
        claimToken: existing.hash,
        claimTokenExpiresAt: existing.expiresAt,
        status: 'INVITED',
      },
    });
    await invite(service);

    const update = prisma.brandInterest.update.mock.calls[0][0].data;
    expect(update.claimToken).toBeUndefined();
    expect(update.claimTokenExpiresAt).toBeUndefined();
    expect(mail.sendBestEffort.mock.calls[0][0].text).toContain(
      `/claim/${existing.raw}`,
    );
  });

  it('replaces expired links and older links that cannot be shown again', async () => {
    for (const openInterest of [
      {
        id: 'interest_1',
        brandId: 'brand_1',
        prospectId: 'prospect_1',
        claimToken: hashToken('b'.repeat(64)),
        claimTokenExpiresAt: new Date(Date.now() + 86_400_000),
        status: 'INVITED',
      },
      {
        ...issueClaimToken(
          'brand_1',
          'prospect_1',
          new Date('2026-01-01T00:00:00Z'),
        ),
        id: 'interest_1',
        brandId: 'brand_1',
        prospectId: 'prospect_1',
        status: 'INVITED',
      },
    ]) {
      const { service, prisma } = setup({
        contactEmail: null,
        openInterest: {
          ...openInterest,
          claimToken:
            'hash' in openInterest
              ? openInterest.hash
              : openInterest.claimToken,
          claimTokenExpiresAt:
            'expiresAt' in openInterest
              ? openInterest.expiresAt
              : openInterest.claimTokenExpiresAt,
        },
      });
      await invite(service);
      const update = prisma.brandInterest.update.mock.calls[0][0].data;
      expect(update.claimToken).toMatch(/^[0-9a-f]{64}$/);
      expect(update.claimTokenExpiresAt.getTime()).toBeGreaterThan(Date.now());
    }
  });
});
