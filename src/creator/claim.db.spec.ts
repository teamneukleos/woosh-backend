import { issueClaimToken } from './claim-link';
import { ClaimService } from './claim.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  createCreator,
  createFundedBrand,
  createTestPrisma,
  describeWithDb,
  resetDatabase,
} from '../test-support/finance-db';
import {
  RecordingMail,
  testNotifications,
} from '../test-support/notifications';

/**
 * ClaimService against a real, disposable local Postgres (TEST_DATABASE_URL, guarded
 * to localhost + a "test" database name). Transactions, row locks and unique
 * constraints behave as in production. No email leaves the process.
 */
describeWithDb('ClaimService (real database)', () => {
  let prisma: PrismaService;
  let mail: RecordingMail;
  let claims: ClaimService;

  beforeAll(async () => {
    process.env.JWT_ACCESS_SECRET ||= 'test-jwt-secret';
    prisma = createTestPrisma();
    await prisma.$connect();
  });
  afterAll(() => prisma.$disconnect());
  beforeEach(async () => {
    await resetDatabase(prisma);
    mail = new RecordingMail();
    claims = new ClaimService(prisma, testNotifications(prisma, mail));
  });

  let seq = 0;
  async function brandWithInterest(
    prospectId: string,
    opts: { briefTitle?: string } = {},
  ) {
    const { owner, organisation, brand } = await createFundedBrand(prisma);
    const issued = issueClaimToken(brand.id, prospectId);
    const interest = await prisma.brandInterest.create({
      data: {
        brandId: brand.id,
        prospectId,
        status: 'INVITED',
        message: 'Loved your reels',
        claimToken: issued.hash,
        claimTokenExpiresAt: issued.expiresAt,
        createdById: owner.id,
      },
    });
    const brief = await prisma.brief.create({
      data: {
        brandId: brand.id,
        title: opts.briefTitle ?? `Brief ${(seq += 1)}`,
        description: 'Two reels',
        status: 'OPEN',
        deliverables: [{ title: 'Reel' }],
      },
    });
    const invitation = await prisma.briefInvitation.create({
      data: { briefId: brief.id, prospectId, status: 'SENT' },
    });
    const list = await prisma.creatorList.create({
      data: { organisationId: organisation.id, name: 'Shortlist' },
    });
    const listItem = await prisma.creatorListItem.create({
      data: { listId: list.id, prospectId },
    });
    return {
      owner,
      organisation,
      brand,
      interest,
      token: issued.raw,
      brief,
      invitation,
      listItem,
    };
  }

  async function prospect(contactEmail: string | null = null) {
    return prisma.creatorProspect.create({
      data: {
        channel: 'INSTAGRAM',
        handle: `zack${(seq += 1)}`,
        displayName: 'Zack D. Films',
        status: 'CLAIM_PENDING',
        contactEmail,
      },
    });
  }

  async function snapshot(prospectId: string, handle: string) {
    const [
      p,
      interests,
      social,
      conversations,
      invitations,
      items,
      audits,
      users,
    ] = await Promise.all([
      prisma.creatorProspect.findUniqueOrThrow({ where: { id: prospectId } }),
      prisma.brandInterest.findMany({
        where: { prospectId },
        orderBy: { createdAt: 'asc' },
      }),
      prisma.socialAccount.count({ where: { externalId: handle } }),
      prisma.conversation.count(),
      prisma.briefInvitation.findMany({ where: { prospectId } }),
      prisma.creatorListItem.findMany({ where: { prospectId } }),
      prisma.auditEvent.count({ where: { action: 'prospect.claim' } }),
      prisma.user.count(),
    ]);
    return {
      status: p.status,
      claimedProfileId: p.claimedProfileId,
      interestStatuses: interests.map((i) => i.status),
      social,
      conversations,
      invitationOwners: invitations.map((i) => i.creatorProfileId),
      listOwners: items.map((i) => i.creatorProfileId),
      audits,
      users,
    };
  }

  it('registration claim attaches the pending brief invitation and closes other brands’ links', async () => {
    const p = await prospect();
    const martino = await brandWithInterest(p.id);
    const kora = await brandWithInterest(p.id);

    const result = await claims.registerAndClaim(martino.token, {
      name: 'Zack',
      email: 'zack@creator.test',
      password: 'password123',
    });

    const after = await snapshot(p.id, p.handle);
    expect(after.status).toBe('CLAIMED');
    expect(after.claimedProfileId).toBe(result.creatorProfileId);
    expect(after.interestStatuses).toEqual(['CLAIMED', 'CLOSED']);
    expect(after.invitationOwners).toEqual([
      result.creatorProfileId,
      result.creatorProfileId,
    ]);
    expect(after.listOwners).toEqual([
      result.creatorProfileId,
      result.creatorProfileId,
    ]);
    expect(after.social).toBe(1);
    expect(after.conversations).toBe(1);
    // Unchanged behaviour: no contact email, so the account still needs verification.
    expect(result.emailVerified).toBe(false);
    const notified = await prisma.notification.findMany({
      where: { user: { email: 'zack@creator.test' } },
      select: { type: true },
    });
    expect(notified.map((n) => n.type).sort()).toEqual([
      'brief.invited',
      'brief.invited',
      'claim.complete',
    ]);
    // The old kora link is now refused.
    await expect(
      claims.registerAndClaim(kora.token, {
        name: 'Impostor',
        email: 'impostor@creator.test',
        password: 'password123',
      }),
    ).rejects.toThrow('no longer available');
  });

  it('refuses another brand’s link for an already-claimed prospect without moving anything', async () => {
    const p = await prospect();
    const martino = await brandWithInterest(p.id);
    const kora = await brandWithInterest(p.id);
    const owner = await createCreator(prisma);
    await claims.accept(martino.token, owner.user.id);
    // Simulate an older record that was not closed (e.g. claimed before this fix).
    await prisma.brandInterest.update({
      where: { id: kora.interest.id },
      data: { status: 'INVITED' },
    });
    const intruder = await createCreator(prisma);
    const before = await snapshot(p.id, p.handle);

    await expect(claims.accept(kora.token, intruder.user.id)).rejects.toThrow(
      'already been claimed',
    );
    expect(await snapshot(p.id, p.handle)).toEqual(before);
    expect(before.claimedProfileId).toBe(owner.profile.id);
  });

  it('rolls back every change when a later step of the claim fails', async () => {
    const p = await prospect();
    const martino = await brandWithInterest(p.id);
    await brandWithInterest(p.id);
    const before = await snapshot(p.id, p.handle);

    type TxFn = (tx: object) => Promise<unknown>;
    const realTransaction = prisma.$transaction.bind(prisma) as unknown as (
      fn: TxFn,
      options?: unknown,
    ) => Promise<unknown>;
    // Fail the invitation transfer, after the prospect, links, Instagram row,
    // conversation and list items have been written in the transaction.
    const failingInvitations = (delegate: object) =>
      new Proxy(delegate, {
        get(target, method, receiver): unknown {
          if (method === 'update') {
            return () => Promise.reject(new Error('simulated failure'));
          }
          return Reflect.get(target, method, receiver) as unknown;
        },
      });
    const withFailure = (tx: object) =>
      new Proxy(tx, {
        get(target, key, receiver): unknown {
          const value = Reflect.get(target, key, receiver) as unknown;
          return key === 'briefInvitation'
            ? failingInvitations(value as object)
            : value;
        },
      });
    const spy = jest
      .spyOn(prisma, '$transaction')
      .mockImplementation((fn: TxFn, options?: unknown) =>
        realTransaction((tx) => fn(withFailure(tx)), options),
      );

    await expect(
      claims.registerAndClaim(martino.token, {
        name: 'Zack',
        email: 'zack@creator.test',
        password: 'password123',
      }),
    ).rejects.toThrow('simulated failure');
    spy.mockRestore();

    expect(await snapshot(p.id, p.handle)).toEqual(before);
    expect(await prisma.notification.count()).toBe(0);
    expect(mail.sent).toHaveLength(0);
    // The real claim still works afterwards.
    await expect(
      claims.registerAndClaim(martino.token, {
        name: 'Zack',
        email: 'zack@creator.test',
        password: 'password123',
      }),
    ).resolves.toMatchObject({ ok: true });
  });

  it('lets only one of two simultaneous claims succeed', async () => {
    const p = await prospect();
    const martino = await brandWithInterest(p.id);
    const kora = await brandWithInterest(p.id);
    const a = await createCreator(prisma);
    const b = await createCreator(prisma);
    const c = await createCreator(prisma);

    const results = await Promise.allSettled([
      claims.accept(martino.token, a.user.id),
      claims.accept(martino.token, b.user.id),
      claims.accept(kora.token, c.user.id),
    ]);

    const won = results.filter((r) => r.status === 'fulfilled');
    expect(won).toHaveLength(1);
    const winner = (
      won[0] as PromiseFulfilledResult<{ creatorProfileId: string }>
    ).value;
    const after = await snapshot(p.id, p.handle);
    expect(after.claimedProfileId).toBe(winner.creatorProfileId);
    expect(after.social).toBe(1);
    expect(after.conversations).toBe(1);
    expect(after.audits).toBe(1);
    expect(new Set(after.invitationOwners)).toEqual(
      new Set([winner.creatorProfileId]),
    );
  });

  it('signed-in claim requires the invited email when the prospect has one', async () => {
    const p = await prospect('zack@creator.test');
    const martino = await brandWithInterest(p.id);
    const stranger = await createCreator(prisma);
    await expect(
      claims.accept(martino.token, stranger.user.id),
    ).rejects.toThrow('email address that received this claim invite');

    const zack = await createCreator(prisma);
    await prisma.user.update({
      where: { id: zack.user.id },
      data: { email: 'ZACK@creator.test' },
    });
    await expect(
      claims.accept(martino.token, zack.user.id),
    ).resolves.toMatchObject({
      ok: true,
      creatorProfileId: zack.profile.id,
    });
  });

  it('registration still enforces the invited email and verifies on match', async () => {
    const p = await prospect('zack@creator.test');
    const martino = await brandWithInterest(p.id);
    await expect(
      claims.registerAndClaim(martino.token, {
        name: 'Zack',
        email: 'other@creator.test',
        password: 'password123',
      }),
    ).rejects.toThrow('email address that received this claim invite');
    await expect(
      claims.registerAndClaim(martino.token, {
        name: 'Zack',
        email: 'zack@creator.test',
        password: 'password123',
      }),
    ).resolves.toMatchObject({ ok: true, emailVerified: true });
  });

  it('rejects brand and agency accounts', async () => {
    const p = await prospect();
    const martino = await brandWithInterest(p.id);
    // Brand organisation member (the inviting brand's own owner).
    await expect(
      claims.accept(martino.token, martino.owner.id),
    ).rejects.toThrow('Brand and agency accounts cannot claim');
    // Agency organisation member.
    const agencyUser = await prisma.user.create({
      data: {
        email: 'agency@test.woosh',
        status: 'ACTIVE',
        emailVerified: new Date(),
      },
    });
    const agency = await prisma.organisation.create({
      data: { type: 'AGENCY', legalName: 'Agency Ltd', publicName: 'Agency' },
    });
    await prisma.membership.create({
      data: {
        organisationId: agency.id,
        userId: agencyUser.id,
        role: 'VIEWER',
      },
    });
    await expect(claims.accept(martino.token, agencyUser.id)).rejects.toThrow(
      'Brand and agency accounts cannot claim',
    );
    // Brand-scoped teammate without an org membership.
    const teammate = await prisma.user.create({
      data: {
        email: 'teammate@test.woosh',
        status: 'ACTIVE',
        emailVerified: new Date(),
      },
    });
    await prisma.brandMembership.create({
      data: { brandId: martino.brand.id, userId: teammate.id, role: 'VIEWER' },
    });
    await expect(claims.accept(martino.token, teammate.id)).rejects.toThrow(
      'Brand and agency accounts cannot claim',
    );
    expect((await snapshot(p.id, p.handle)).status).toBe('CLAIM_PENDING');
  });

  it('gives a clear error to a creator who already claimed a different prospect', async () => {
    const first = await prospect();
    const second = await prospect();
    const one = await brandWithInterest(first.id);
    const two = await brandWithInterest(second.id);
    const creator = await createCreator(prisma);
    await claims.accept(one.token, creator.user.id);

    const before = await snapshot(second.id, second.handle);
    await expect(claims.accept(two.token, creator.user.id)).rejects.toThrow(
      'already claimed a different account',
    );
    expect(await snapshot(second.id, second.handle)).toEqual(before);
  });

  it('keeps a committed claim when every notification fails', async () => {
    const p = await prospect();
    const martino = await brandWithInterest(p.id);
    const create = jest.fn().mockRejectedValue(new Error('notifications down'));
    const isolated = new ClaimService(prisma, { create } as never);
    jest.spyOn(isolated['logger'], 'error').mockImplementation(() => undefined);
    const creator = await createCreator(prisma);

    await expect(
      isolated.accept(martino.token, creator.user.id),
    ).resolves.toMatchObject({
      ok: true,
      creatorProfileId: creator.profile.id,
    });
    const after = await snapshot(p.id, p.handle);
    expect(after.status).toBe('CLAIMED');
    expect(after.claimedProfileId).toBe(creator.profile.id);
    expect(after.invitationOwners).toEqual([creator.profile.id]);
    // prospect.claimed, brief.invited, claim.complete — all attempted.
    expect(create).toHaveBeenCalledTimes(3);
  });

  it('claims an UNCLAIMED prospect but refuses an inconsistent CLAIMED one', async () => {
    const open = await prospect();
    await prisma.creatorProspect.update({
      where: { id: open.id },
      data: { status: 'UNCLAIMED' },
    });
    const openLink = await brandWithInterest(open.id);
    const creator = await createCreator(prisma);
    await expect(
      claims.accept(openLink.token, creator.user.id),
    ).resolves.toMatchObject({
      ok: true,
    });

    // CLAIMED without a claimedProfileId is not a claimable state.
    const odd = await prospect();
    await prisma.creatorProspect.update({
      where: { id: odd.id },
      data: { status: 'CLAIMED' },
    });
    const oddLink = await brandWithInterest(odd.id);
    const other = await createCreator(prisma);
    const before = await snapshot(odd.id, odd.handle);
    await expect(claims.accept(oddLink.token, other.user.id)).rejects.toThrow(
      'already been claimed',
    );
    expect(await snapshot(odd.id, odd.handle)).toEqual(before);
  });
});
