import { Prisma } from '@prisma/client';
import { hashToken } from '../common/crypto/tokens';
import { ClaimService, mapClaimError } from './claim.service';

/**
 * ClaimService guard rails with Prisma mocked (runs without a database). The full
 * transactional behaviour is covered against a real local database in claim.db.spec.ts.
 */
describe('ClaimService guard rails', () => {
  const future = new Date(Date.now() + 86_400_000);

  function interest(prospect: Record<string, unknown> = {}) {
    return {
      id: 'interest_1',
      brandId: 'brand_1',
      prospectId: 'prospect_1',
      status: 'INVITED',
      claimToken: hashToken('t'),
      claimTokenExpiresAt: future,
      createdById: 'brand_user',
      message: null,
      brand: { id: 'brand_1', name: 'Martino' },
      creatorProfile: null,
      prospect: {
        id: 'prospect_1',
        channel: 'INSTAGRAM',
        handle: 'zackdfilms',
        displayName: 'Zack D. Films',
        status: 'CLAIM_PENDING',
        claimedProfileId: null,
        contactEmail: null,
        locationCountry: null,
        locationCity: null,
        categories: [],
        ...prospect,
      },
    };
  }

  function setup(opts: {
    interest?: ReturnType<typeof interest>;
    user?: Record<string, unknown> | null;
    alreadyClaimed?: boolean;
    transaction?: jest.Mock;
  }) {
    const notifications = { create: jest.fn() };
    const prisma = {
      brandInterest: {
        findUnique: jest.fn().mockResolvedValue(opts.interest ?? interest()),
      },
      user: {
        findUnique: jest.fn().mockResolvedValue(
          opts.user === undefined
            ? {
                email: 'zack@creator.test',
                creatorProfile: null,
                memberships: [],
                brandMemberships: [],
              }
            : opts.user,
        ),
      },
      creatorProspect: {
        findUnique: jest
          .fn()
          .mockResolvedValue(opts.alreadyClaimed ? { id: 'other' } : null),
      },
      $transaction: opts.transaction ?? jest.fn(),
    };
    const service = new ClaimService(prisma as never, notifications as never);
    return { service, prisma, notifications };
  }

  it('rejects a prospect that is already claimed before touching anything', async () => {
    for (const prospect of [
      { status: 'CLAIMED' },
      { claimedProfileId: 'profile_owner' },
    ]) {
      const { service, prisma } = setup({ interest: interest(prospect) });
      await expect(service.accept('t', 'user_2')).rejects.toThrow(
        'already been claimed',
      );
      expect(prisma.$transaction).not.toHaveBeenCalled();
    }
  });

  it('requires the invited email on the signed-in path', async () => {
    const { service, prisma } = setup({
      interest: interest({ contactEmail: 'zack@creator.test' }),
      user: {
        email: 'someone@else.test',
        creatorProfile: null,
        memberships: [],
        brandMemberships: [],
      },
    });
    await expect(service.accept('t', 'user_2')).rejects.toThrow(
      'email address that received this claim invite',
    );
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it.each([
    ['brand organisation member', [{ organisation: { type: 'BRAND' } }], []],
    ['agency organisation member', [{ organisation: { type: 'AGENCY' } }], []],
    ['brand teammate', [], [{ brandId: 'brand_1' }]],
  ])('rejects a %s', async (_label, memberships, brandMemberships) => {
    const { service, prisma } = setup({
      user: {
        email: 'brand@martino.test',
        creatorProfile: null,
        memberships,
        brandMemberships,
      },
    });
    await expect(service.accept('t', 'user_brand')).rejects.toThrow(
      'Brand and agency accounts cannot claim',
    );
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('gives a clear error to a profile that already claimed another prospect', async () => {
    const { service, prisma } = setup({
      user: {
        email: 'zack@creator.test',
        creatorProfile: { id: 'profile_1' },
        memberships: [],
        brandMemberships: [],
      },
      alreadyClaimed: true,
    });
    await expect(service.accept('t', 'user_1')).rejects.toThrow(
      'already claimed a different account',
    );
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('turns a unique-constraint race on claimedProfileId into the same clear error', async () => {
    const { service, notifications } = setup({
      transaction: jest.fn().mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
          code: 'P2002',
          clientVersion: 'test',
          // Shape Prisma 6.7 reports on Postgres.
          meta: { modelName: 'CreatorProspect', target: ['claimedProfileId'] },
        }),
      ),
    });
    await expect(service.accept('t', 'user_1')).rejects.toThrow(
      'already claimed a different account',
    );
    expect(notifications.create).not.toHaveBeenCalled();
  });

  it('aborts when the conditional prospect update matches nothing (lost race)', async () => {
    const tx = {
      user: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'user_1',
          name: 'Zack',
          creatorProfile: { id: 'profile_1', displayName: 'Zack' },
        }),
      },
      creatorProspect: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      brandInterest: { updateMany: jest.fn() },
      socialAccount: { upsert: jest.fn() },
    };
    const { service, notifications } = setup({
      transaction: jest.fn((fn: (client: typeof tx) => Promise<unknown>) =>
        fn(tx),
      ),
    });
    await expect(service.accept('t', 'user_1')).rejects.toThrow(
      'already been claimed',
    );
    expect(tx.brandInterest.updateMany).not.toHaveBeenCalled();
    expect(tx.socialAccount.upsert).not.toHaveBeenCalled();
    expect(notifications.create).not.toHaveBeenCalled();
  });

  it('only lets the allow-listed prospect states through the conditional update', async () => {
    const tx = {
      user: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'user_1',
          name: 'Zack',
          creatorProfile: { id: 'profile_1', displayName: 'Zack' },
        }),
      },
      creatorProspect: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    };
    const { service } = setup({
      transaction: jest.fn((fn: (client: typeof tx) => Promise<unknown>) =>
        fn(tx),
      ),
    });
    await expect(service.accept('t', 'user_1')).rejects.toThrow();
    expect(tx.creatorProspect.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'prospect_1',
        status: { in: ['UNCLAIMED', 'CLAIM_PENDING'] },
        claimedProfileId: null,
      },
      data: { status: 'CLAIMED', claimedProfileId: 'profile_1' },
    });
  });

  it('rejects a prospect in a state outside the claimable allow-list', async () => {
    // Simulates a lifecycle state added later (not in today's enum).
    const { service, prisma } = setup({
      interest: interest({ status: 'ARCHIVED' }),
    });
    await expect(service.accept('t', 'user_1')).rejects.toThrow(
      'already been claimed',
    );
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});

describe('ClaimService notifications after a committed claim', () => {
  it('attempts every notification even when earlier ones fail, and logs each failure', async () => {
    const create = jest
      .fn()
      .mockRejectedValueOnce(new Error('brand notification down'))
      .mockRejectedValueOnce(new Error('first brief notification down'))
      .mockResolvedValue({});
    const service = new ClaimService({} as never, { create } as never);
    const logged = jest
      .spyOn(service['logger'], 'error')
      .mockImplementation(() => undefined);

    await expect(
      service['notifyAfterClaim']({
        interest: {
          createdById: 'brand_user',
          brand: { name: 'Martino' },
        } as never,
        prospect: { id: 'prospect_1', handle: 'zackdfilms' } as never,
        user: { id: 'user_1' },
        profile: { id: 'profile_1', displayName: 'Zack' },
        attachedBriefs: [
          {
            id: 'inv_1',
            brief: { id: 'b1', title: 'One', brand: { name: 'Martino' } },
          },
          {
            id: 'inv_2',
            brief: { id: 'b2', title: 'Two', brand: { name: 'Kora' } },
          },
        ],
      }),
    ).resolves.toBeUndefined();

    expect(create.mock.calls.map(([n]: [{ type: string }]) => n.type)).toEqual([
      'prospect.claimed',
      'brief.invited',
      'brief.invited',
      'claim.complete',
    ]);
    expect(logged).toHaveBeenCalledTimes(2);
    expect(String(logged.mock.calls[0][0])).toContain('prospect.claimed');
    expect(String(logged.mock.calls[1][0])).toContain('brief.invited');
  });
});

describe('mapClaimError', () => {
  const p2002 = (meta: Record<string, unknown>) =>
    new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
      code: 'P2002',
      clientVersion: 'test',
      meta,
    });

  it('maps the creator-profile claim constraint, by field or constraint name', () => {
    for (const meta of [
      { modelName: 'CreatorProspect', target: ['claimedProfileId'] },
      { target: 'CreatorProspect_claimedProfileId_key' },
    ]) {
      expect((mapClaimError(p2002(meta)) as Error).message).toContain(
        'already claimed a different account',
      );
    }
  });

  it('maps a duplicate user email to the existing-account message', () => {
    expect(
      (mapClaimError(p2002({ modelName: 'User', target: ['email'] })) as Error)
        .message,
    ).toContain('Account exists');
  });

  it('leaves unrelated unique-constraint errors unchanged', () => {
    for (const meta of [
      { modelName: 'SocialAccount', target: ['channel', 'externalId'] },
      { modelName: 'CreatorProfile', target: ['userId'] },
      // An `email` field on another model is not the user email constraint.
      { modelName: 'TeamInvite', target: ['email'] },
      {},
    ]) {
      const error = p2002(meta);
      expect(mapClaimError(error)).toBe(error);
    }
  });

  it('leaves non-P2002 errors unchanged', () => {
    const error = new Error('connection reset');
    expect(mapClaimError(error)).toBe(error);
  });
});
