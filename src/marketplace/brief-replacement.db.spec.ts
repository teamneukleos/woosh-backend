jest.mock('@nestjs/schedule', () => ({
  Cron: () => () => undefined,
  CronExpression: { EVERY_MINUTE: '* * * * *' },
}));

import { Prisma } from '@prisma/client';
import { WorkspaceService } from '../organisation/workspace.service';
import { WalletService } from '../payments/wallet.service';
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
import { BriefsService } from './briefs.service';
import { SelectionService } from './selection.service';

/**
 * Published-brief duplication and replacement against a real local Postgres
 * (TEST_DATABASE_URL, localhost + "test" database only). No email leaves the process.
 */
describeWithDb('Brief duplication and replacement (real database)', () => {
  let prisma: PrismaService;
  let briefs: BriefsService;
  let selection: SelectionService;
  let mail: RecordingMail;

  beforeAll(async () => {
    process.env.JWT_ACCESS_SECRET ||= 'test-jwt-secret';
    prisma = createTestPrisma();
    await prisma.$connect();
  });
  afterAll(() => prisma.$disconnect());
  beforeEach(async () => {
    await resetDatabase(prisma);
    mail = new RecordingMail();
    const workspace = new WorkspaceService(prisma);
    const notifications = testNotifications(prisma, mail);
    briefs = new BriefsService(prisma, workspace, mail, notifications);
    selection = new SelectionService(
      prisma,
      workspace,
      new WalletService(prisma, workspace, notifications),
      notifications,
    );
  });

  const future = () => new Date(Date.now() + 7 * 86_400_000);

  /** A verified organisation with one live brief carrying every content field. */
  async function liveBrand(balance = 0) {
    const brand = await createFundedBrand(prisma, balance);
    await prisma.organisation.update({
      where: { id: brand.organisation.id },
      data: { verifiedAt: new Date() },
    });
    const original = await prisma.brief.create({
      data: {
        brandId: brand.brand.id,
        title: 'Lagos launch reels',
        internalReference: 'PO-1234',
        objective: 'Drive launch awareness',
        description: 'Three reels.\n\nShow the product in daily use.',
        category: 'Beauty',
        status: 'OPEN',
        distribution: 'HYBRID',
        rateMode: 'RANGE_NEGOTIABLE',
        rateMin: 100_000,
        rateMax: 180_000,
        currency: 'NGN',
        channels: ['INSTAGRAM', 'TIKTOK'],
        eligibility: { minFollowers: 10_000, locations: 'Lagos' },
        deliverables: [
          {
            title: 'Reel',
            channel: 'INSTAGRAM',
            requirements: { length: '30s' },
          },
          { title: 'TikTok', channel: 'TIKTOK', dueAt: '2026-12-20' },
        ],
        rights: { usage: 'Organic 30 days' },
        timing: { postingWindow: '1–15 Dec', contentDue: '10 Dec' },
        screeningQuestions: [{ question: 'Have you used the product?' }],
        maxCreators: 3,
        applicationDeadline: future(),
        publishedAt: new Date(Date.now() - 86_400_000),
      },
    });
    return { ...brand, original };
  }

  async function admin() {
    return prisma.user.create({
      data: {
        email: `admin-${Date.now()}@test.woosh`,
        status: 'ACTIVE',
        isPlatformAdmin: true,
      },
    });
  }

  async function publishedCreator() {
    const creator = await createCreator(prisma);
    await prisma.creatorProfile.update({
      where: { id: creator.profile.id },
      data: { marketplaceStatus: 'PUBLISHED' },
    });
    return creator;
  }

  /** Duplicate → set a deadline → submit, returning the replacement awaiting review. */
  async function pendingReplacement(ownerId: string, sourceId: string) {
    const draft = await briefs.duplicate(ownerId, sourceId);
    await briefs.updateDraft(ownerId, draft.id, {
      applicationDeadline: future().toISOString(),
    });
    await briefs.publish(ownerId, draft.id);
    return draft;
  }

  /** …then approve it, which pauses the original automatically. */
  async function liveReplacement(ownerId: string, originalId: string) {
    const draft = await pendingReplacement(ownerId, originalId);
    await briefs.moderate((await admin()).id, draft.id, true);
    return draft;
  }

  const statusOf = async (id: string) =>
    (await prisma.brief.findUniqueOrThrow({ where: { id } })).status;

  // ── Duplication ──────────────────────────────────────────────────────────

  it('copies every content field into a new DRAFT linked to the original', async () => {
    const { owner, original } = await liveBrand();
    const draft = await briefs.duplicate(owner.id, original.id);
    const copy = await prisma.brief.findUniqueOrThrow({
      where: { id: draft.id },
    });

    // Every scalar column is either copied or deliberately reset; a new column fails this.
    const reset = new Set([
      'id',
      'status',
      'publishedAt',
      'applicationDeadline',
      'duplicatedFromId',
      'replacedById',
      'createdAt',
      'updatedAt',
    ]);
    for (const field of Object.values(Prisma.BriefScalarFieldEnum)) {
      if (reset.has(field)) continue;
      expect([field, copy[field]]).toEqual([field, original[field]]);
    }
    expect(copy.id).not.toBe(original.id);
    expect(copy.status).toBe('DRAFT');
    expect(copy.publishedAt).toBeNull();
    expect(copy.applicationDeadline).toBeNull();
    expect(copy.duplicatedFromId).toBe(original.id);
    expect(copy.replacedById).toBeNull();
    expect(copy.createdAt.getTime()).toBeGreaterThan(
      original.createdAt.getTime(),
    );
  });

  it('copies no related records and leaves the original untouched', async () => {
    const { owner, brand, original } = await liveBrand();
    const creator = await createCreator(prisma);
    const invitee = await createCreator(prisma);
    const application = await prisma.application.create({
      data: {
        briefId: original.id,
        creatorProfileId: creator.profile.id,
        status: 'SHORTLISTED',
      },
    });
    await prisma.offer.create({
      data: {
        applicationId: application.id,
        amount: 150_000,
        createdById: owner.id,
      },
    });
    await prisma.briefInvitation.create({
      data: {
        briefId: original.id,
        creatorProfileId: invitee.profile.id,
        status: 'DECLINED',
      },
    });
    await prisma.campaign.create({
      data: { brandId: brand.id, briefId: original.id, title: 'Live campaign' },
    });
    await prisma.auditEvent.create({
      data: {
        actorId: owner.id,
        action: 'brief.publish',
        targetType: 'Brief',
        targetId: original.id,
      },
    });
    const before = await prisma.brief.findUniqueOrThrow({
      where: { id: original.id },
      include: {
        applications: { include: { offers: true } },
        invitations: true,
        campaigns: true,
      },
    });

    const draft = await briefs.duplicate(owner.id, original.id);

    const copy = await prisma.brief.findUniqueOrThrow({
      where: { id: draft.id },
      include: {
        applications: true,
        invitations: true,
        campaigns: true,
        duplicates: true,
      },
    });
    expect(copy.applications).toEqual([]);
    expect(copy.invitations).toEqual([]);
    expect(copy.campaigns).toEqual([]);
    expect(copy.duplicates).toEqual([]);
    expect(
      await prisma.conversation.count({
        where: { application: { briefId: draft.id } },
      }),
    ).toBe(0);
    expect(await prisma.notification.count()).toBe(0);
    expect(
      await prisma.analyticsEvent.count({ where: { briefId: draft.id } }),
    ).toBe(0);
    expect(
      (await prisma.auditEvent.findMany({ where: { targetId: draft.id } })).map(
        (a) => a.action,
      ),
    ).toEqual(['brief.duplicate']);
    expect(
      await prisma.brief.findUniqueOrThrow({
        where: { id: original.id },
        include: {
          applications: { include: { offers: true } },
          invitations: true,
          campaigns: true,
        },
      }),
    ).toEqual(before);
  });

  it('only lets members with briefs.manage on the same brand duplicate', async () => {
    const { owner, organisation, original } = await liveBrand();
    const viewer = await prisma.user.create({
      data: {
        email: 'viewer@test.woosh',
        status: 'ACTIVE',
        emailVerified: new Date(),
      },
    });
    await prisma.membership.create({
      data: {
        organisationId: organisation.id,
        userId: viewer.id,
        role: 'VIEWER',
      },
    });
    const other = await createFundedBrand(prisma);
    await expect(briefs.duplicate(viewer.id, original.id)).rejects.toThrow(
      'permission',
    );
    await expect(briefs.duplicate(other.owner.id, original.id)).rejects.toThrow(
      'permission',
    );
    await expect(
      briefs.duplicate(owner.id, original.id),
    ).resolves.toMatchObject({ status: 'DRAFT' });
    expect(await prisma.brief.count()).toBe(2);
  });

  it('refuses to duplicate drafts, briefs in review and rejected briefs', async () => {
    const { owner, original } = await liveBrand();
    for (const status of [
      'DRAFT',
      'PENDING_MODERATION',
      'CANCELLED',
    ] as const) {
      await prisma.brief.update({
        where: { id: original.id },
        data: { status },
      });
      await expect(briefs.duplicate(owner.id, original.id)).rejects.toThrow();
    }
    for (const status of ['OPEN', 'SELECTING', 'PAUSED', 'CLOSED'] as const) {
      await prisma.brief.update({
        where: { id: original.id },
        data: { status },
      });
      await expect(
        briefs.duplicate(owner.id, original.id),
      ).resolves.toMatchObject({ status: 'DRAFT' });
    }
  });

  // ── Draft editing ────────────────────────────────────────────────────────

  it('edits only drafts; published, pending, paused and closed briefs are never changed', async () => {
    const { owner, original } = await liveBrand();
    for (const status of [
      'OPEN',
      'SELECTING',
      'PENDING_MODERATION',
      'PAUSED',
      'CLOSED',
      'CANCELLED',
    ] as const) {
      await prisma.brief.update({
        where: { id: original.id },
        data: { status },
      });
      const before = await prisma.brief.findUniqueOrThrow({
        where: { id: original.id },
      });
      await expect(
        briefs.updateDraft(owner.id, original.id, { title: 'Changed terms' }),
      ).rejects.toThrow('Only draft briefs can be edited');
      expect(
        await prisma.brief.findUniqueOrThrow({ where: { id: original.id } }),
      ).toEqual(before);
    }
  });

  it('changes only the fields sent and keeps fields the composer does not show', async () => {
    const { owner, original } = await liveBrand();
    const draft = await briefs.duplicate(owner.id, original.id);
    await briefs.updateDraft(owner.id, draft.id, {
      title: 'Lagos launch reels v2',
      rateMode: 'FIXED_NEGOTIABLE',
      rateAmount: 160_000,
      rateMin: null as never,
      rateMax: null as never,
      rights: { usage: 'Organic 60 days' },
    });
    const saved = await prisma.brief.findUniqueOrThrow({
      where: { id: draft.id },
    });
    expect(saved).toMatchObject({
      title: 'Lagos launch reels v2',
      rateMode: 'FIXED_NEGOTIABLE',
      rights: { usage: 'Organic 60 days' },
      rateMin: null,
      rateMax: null,
      // untouched
      internalReference: 'PO-1234',
      objective: 'Drive launch awareness',
      maxCreators: 3,
      screeningQuestions: original.screeningQuestions,
      deliverables: original.deliverables,
      eligibility: original.eligibility,
      timing: original.timing,
      brandId: original.brandId,
      duplicatedFromId: original.id,
      status: 'DRAFT',
    });
    expect(Number(saved.rateAmount)).toBe(160_000);
  });

  it('validates rates against the merged draft', async () => {
    const { owner, original } = await liveBrand();
    const draft = await briefs.duplicate(owner.id, original.id);
    await expect(
      briefs.updateDraft(owner.id, draft.id, { rateMin: 200_000 }),
    ).rejects.toThrow('Minimum rate cannot exceed maximum rate');
    await expect(
      briefs.updateDraft(owner.id, draft.id, {
        rateMode: 'FIXED_NON_NEGOTIABLE',
      }),
    ).rejects.toThrow('positive amount');
    await expect(
      briefs.updateDraft(owner.id, draft.id, { title: null as never }),
    ).rejects.toThrow('cannot be empty');
    const unchanged = await prisma.brief.findUniqueOrThrow({
      where: { id: draft.id },
    });
    expect(Number(unchanged.rateMin)).toBe(100_000);
  });

  it('refuses a stale edit and lets only one of two concurrent edits win', async () => {
    const { owner, original } = await liveBrand();
    const draft = await briefs.duplicate(owner.id, original.id);
    const seen = (
      await prisma.brief.findUniqueOrThrow({ where: { id: draft.id } })
    ).updatedAt.toISOString();

    const results = await Promise.allSettled([
      briefs.updateDraft(owner.id, draft.id, {
        title: 'Edit A',
        expectedUpdatedAt: seen,
      }),
      briefs.updateDraft(owner.id, draft.id, {
        title: 'Edit B',
        expectedUpdatedAt: seen,
      }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    await expect(
      briefs.updateDraft(owner.id, draft.id, {
        title: 'Edit C',
        expectedUpdatedAt: seen,
      }),
    ).rejects.toThrow('changed since you opened it');
  });

  // ── Moderation and automatic retirement ──────────────────────────────────

  it('always sends a replacement to admin review, even for an established verified org', async () => {
    const { owner, brand, original } = await liveBrand();
    // Control: a normal brief from this org auto-publishes.
    const normal = await prisma.brief.create({
      data: {
        brandId: brand.id,
        title: 'Normal brief',
        description: 'Normal description',
        rateAmount: 50_000,
      },
    });
    await expect(briefs.publish(owner.id, normal.id)).resolves.toMatchObject({
      status: 'OPEN',
    });

    const draft = await briefs.duplicate(owner.id, original.id);
    const submitted = await briefs.publish(owner.id, draft.id);
    expect(submitted).toMatchObject({
      status: 'PENDING_MODERATION',
      moderationPath: 'admin_review_queue',
    });
    // Re-submitting does not let it skip review either.
    await expect(briefs.publish(owner.id, draft.id)).resolves.toMatchObject({
      status: 'PENDING_MODERATION',
    });
    expect(await statusOf(original.id)).toBe('OPEN');
  });

  it('refuses to publish a brief whose deadline has passed', async () => {
    const { owner, original } = await liveBrand();
    const draft = await briefs.duplicate(owner.id, original.id);
    await briefs.updateDraft(owner.id, draft.id, {
      applicationDeadline: '2020-01-01',
    });
    await expect(briefs.publish(owner.id, draft.id)).rejects.toThrow(
      'deadline in the future',
    );
    expect(await statusOf(draft.id)).toBe('DRAFT');
  });

  it('keeps the original live when the replacement is duplicated, submitted or rejected', async () => {
    const { owner, original } = await liveBrand();
    const draft = await briefs.duplicate(owner.id, original.id);
    expect(await statusOf(original.id)).toBe('OPEN');

    await briefs.updateDraft(owner.id, draft.id, {
      applicationDeadline: future().toISOString(),
    });
    await briefs.publish(owner.id, draft.id);
    expect(await statusOf(original.id)).toBe('OPEN');

    await briefs.moderate((await admin()).id, draft.id, false, 'Rate too low');
    expect(await statusOf(draft.id)).toBe('CANCELLED');
    expect(
      await prisma.brief.findUniqueOrThrow({ where: { id: original.id } }),
    ).toMatchObject({ status: 'OPEN', replacedById: null });
    expect(
      await prisma.auditEvent.count({ where: { action: 'brief.retire' } }),
    ).toBe(0);
  });

  it('pauses the original automatically when its replacement is approved', async () => {
    const { owner, original } = await liveBrand();
    const draft = await pendingReplacement(owner.id, original.id);
    const reviewer = await admin();

    const approved = await briefs.moderate(reviewer.id, draft.id, true);

    expect(approved).toMatchObject({ status: 'OPEN' });
    expect(approved.publishedAt).toBeTruthy();
    expect(
      await prisma.brief.findUniqueOrThrow({ where: { id: original.id } }),
    ).toMatchObject({ status: 'PAUSED', replacedById: draft.id });
    const retire = await prisma.auditEvent.findFirstOrThrow({
      where: { action: 'brief.retire', targetId: original.id },
    });
    expect(retire).toMatchObject({ actorId: reviewer.id });
    expect(retire.after).toEqual({
      status: 'PAUSED',
      replacementBriefId: draft.id,
      trigger: 'replacement_approved',
    });
    const approval = await prisma.auditEvent.findFirstOrThrow({
      where: { action: 'brief.moderate.approve', targetId: draft.id },
    });
    expect(approval.after).toMatchObject({
      replacementFor: original.id,
      pausedOriginalId: original.id,
    });
    // The brand is told the original was paused.
    const notice = await prisma.notification.findFirstOrThrow({
      where: { type: 'brief.approved' },
    });
    expect(notice.body).toContain('is now paused');

    // Both briefs can identify each other in the brand view.
    expect((await briefs.get(owner.id, original.id)).replacedBy).toMatchObject({
      id: draft.id,
      status: 'OPEN',
    });
    expect((await briefs.get(owner.id, draft.id)).duplicatedFrom).toMatchObject(
      { id: original.id, status: 'PAUSED' },
    );
  });

  it.each(['OPEN', 'SELECTING'] as const)(
    'refuses to approve a replacement whose deadline passed during review (original %s)',
    async (originalStatus) => {
      const { owner, original } = await liveBrand();
      await prisma.brief.update({
        where: { id: original.id },
        data: { status: originalStatus },
      });
      const draft = await pendingReplacement(owner.id, original.id);
      // Time passes while the replacement waits in the queue.
      await prisma.brief.update({
        where: { id: draft.id },
        data: { applicationDeadline: new Date(Date.now() - 60_000) },
      });
      const before = await prisma.brief.findUniqueOrThrow({
        where: { id: original.id },
      });

      await expect(
        briefs.moderate((await admin()).id, draft.id, true),
      ).rejects.toThrow('application deadline has passed');

      expect(await statusOf(draft.id)).toBe('PENDING_MODERATION');
      expect(
        (await prisma.brief.findUniqueOrThrow({ where: { id: draft.id } }))
          .publishedAt,
      ).toBeNull();
      expect(
        await prisma.brief.findUniqueOrThrow({ where: { id: original.id } }),
      ).toEqual(before);
      expect(before).toMatchObject({
        status: originalStatus,
        replacedById: null,
      });
      expect(
        await prisma.auditEvent.count({
          where: {
            action: { in: ['brief.moderate.approve', 'brief.retire'] },
          },
        }),
      ).toBe(0);
      expect(
        await prisma.notification.count({ where: { type: 'brief.approved' } }),
      ).toBe(0);

      // Rejecting it is still possible, and leaves the original alone too.
      await briefs.moderate(
        (await admin()).id,
        draft.id,
        false,
        'Deadline passed',
      );
      expect(await statusOf(draft.id)).toBe('CANCELLED');
      expect(await statusOf(original.id)).toBe(originalStatus);
    },
  );

  it('rolls back the approval if pausing the original fails', async () => {
    const { owner, original } = await liveBrand();
    const draft = await pendingReplacement(owner.id, original.id);
    const reviewer = await admin();

    type TxFn = (tx: object) => Promise<unknown>;
    const realTransaction = prisma.$transaction.bind(prisma) as unknown as (
      fn: TxFn,
      options?: unknown,
    ) => Promise<unknown>;
    // Let the replacement's own update through, then fail the original's pause.
    const failSecondUpdateMany = (delegate: object) => {
      let calls = 0;
      return new Proxy(delegate, {
        get(target, method, receiver): unknown {
          const value = Reflect.get(target, method, receiver) as unknown;
          if (method !== 'updateMany' || typeof value !== 'function')
            return value;
          return (...args: unknown[]) => {
            calls += 1;
            if (calls === 2)
              return Promise.reject(new Error('simulated failure'));
            return (value as (...a: unknown[]) => unknown).apply(target, args);
          };
        },
      });
    };
    const spy = jest
      .spyOn(prisma, '$transaction')
      .mockImplementation((fn: TxFn, options?: unknown) =>
        realTransaction((tx) => {
          // One counting proxy per transaction, so every `tx.brief` access shares it.
          let briefProxy: object | undefined;
          return fn(
            new Proxy(tx, {
              get(target, key, receiver): unknown {
                const value = Reflect.get(target, key, receiver) as unknown;
                if (key !== 'brief') return value;
                briefProxy ??= failSecondUpdateMany(value as object);
                return briefProxy;
              },
            }),
          );
        }, options),
      );

    await expect(briefs.moderate(reviewer.id, draft.id, true)).rejects.toThrow(
      'simulated failure',
    );
    spy.mockRestore();

    // Neither the approval nor the pause was applied, and nobody was notified.
    expect(await statusOf(draft.id)).toBe('PENDING_MODERATION');
    expect(
      await prisma.brief.findUniqueOrThrow({ where: { id: original.id } }),
    ).toMatchObject({ status: 'OPEN', replacedById: null });
    expect(
      await prisma.auditEvent.count({
        where: { action: { in: ['brief.moderate.approve', 'brief.retire'] } },
      }),
    ).toBe(0);
    expect(await prisma.notification.count()).toBe(0);
    // A retry works.
    await briefs.moderate(reviewer.id, draft.id, true);
    expect(await statusOf(original.id)).toBe('PAUSED');
  });

  it('does not pause an original from another brand or one that is no longer live', async () => {
    const { owner, original } = await liveBrand();
    const reviewer = await admin();
    const other = await createFundedBrand(prisma);
    // A corrupted cross-brand link: approval succeeds, the original is untouched.
    const foreign = await prisma.brief.create({
      data: {
        brandId: other.brand.id,
        title: 'Foreign',
        description: 'Other brand brief',
        status: 'PENDING_MODERATION',
        rateAmount: 1,
        duplicatedFromId: original.id,
      },
    });
    await briefs.moderate(reviewer.id, foreign.id, true);
    expect(
      await prisma.brief.findUniqueOrThrow({ where: { id: original.id } }),
    ).toMatchObject({ status: 'OPEN', replacedById: null });

    // An original the brand already closed stays closed.
    const draft = await pendingReplacement(owner.id, original.id);
    await briefs.closeBrief(owner.id, original.id);
    await briefs.moderate(reviewer.id, draft.id, true);
    expect(
      await prisma.brief.findUniqueOrThrow({ where: { id: original.id } }),
    ).toMatchObject({ status: 'CLOSED', replacedById: null });
    expect(await statusOf(draft.id)).toBe('OPEN');
    expect(
      await prisma.auditEvent.count({ where: { action: 'brief.retire' } }),
    ).toBe(0);
  });

  it('pauses the original once when two replacements are approved at the same time', async () => {
    const { owner, original } = await liveBrand();
    const first = await pendingReplacement(owner.id, original.id);
    const second = await pendingReplacement(owner.id, original.id);
    const reviewer = await admin();

    const results = await Promise.allSettled([
      briefs.moderate(reviewer.id, first.id, true),
      briefs.moderate(reviewer.id, second.id, true),
    ]);
    // A serialization conflict may make one approval fail cleanly; retry it as an admin would.
    for (const [index, r] of results.entries()) {
      if (r.status === 'rejected') {
        expect(String(r.reason)).toContain('changed at the same time');
        await briefs.moderate(reviewer.id, [first.id, second.id][index], true);
      }
    }

    const after = await prisma.brief.findUniqueOrThrow({
      where: { id: original.id },
    });
    expect(after.status).toBe('PAUSED');
    expect([first.id, second.id]).toContain(after.replacedById);
    expect(
      await prisma.auditEvent.count({ where: { action: 'brief.retire' } }),
    ).toBe(1);
    expect([await statusOf(first.id), await statusOf(second.id)]).toEqual([
      'OPEN',
      'OPEN',
    ]);
  });

  it('applies only one of two concurrent reviews of the same replacement', async () => {
    const { owner, original } = await liveBrand();
    const draft = await pendingReplacement(owner.id, original.id);
    const reviewer = await admin();

    const results = await Promise.allSettled([
      briefs.moderate(reviewer.id, draft.id, true),
      briefs.moderate(reviewer.id, draft.id, false, 'No'),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const status = await statusOf(draft.id);
    // The original is paused exactly when the approval is the decision that won.
    expect(await statusOf(original.id)).toBe(
      status === 'OPEN' ? 'PAUSED' : 'OPEN',
    );
    expect(
      await prisma.auditEvent.count({
        where: {
          action: { in: ['brief.moderate.approve', 'brief.moderate.reject'] },
          targetId: draft.id,
        },
      }),
    ).toBe(1);
  });

  // ── Rejected replacements ────────────────────────────────────────────────

  it('duplicates a rejected replacement into a new draft that still replaces the original', async () => {
    const { owner, original } = await liveBrand();
    const reviewer = await admin();
    const rejected = await pendingReplacement(owner.id, original.id);
    await prisma.brief.update({
      where: { id: rejected.id },
      data: { status: 'DRAFT' },
    });
    await briefs.updateDraft(owner.id, rejected.id, {
      title: 'Revised terms',
      rights: { usage: 'Organic 90 days' },
    });
    await briefs.publish(owner.id, rejected.id);
    await briefs.moderate(reviewer.id, rejected.id, false, 'Rate too low');
    const rejectedBefore = await prisma.brief.findUniqueOrThrow({
      where: { id: rejected.id },
    });

    const retry = await briefs.duplicate(owner.id, rejected.id);

    const copy = await prisma.brief.findUniqueOrThrow({
      where: { id: retry.id },
    });
    expect(copy).toMatchObject({
      status: 'DRAFT',
      title: 'Revised terms',
      rights: { usage: 'Organic 90 days' },
      duplicatedFromId: original.id,
      applicationDeadline: null,
      publishedAt: null,
    });
    expect(
      await prisma.brief.findUniqueOrThrow({ where: { id: rejected.id } }),
    ).toEqual(rejectedBefore);
    const audit = await prisma.auditEvent.findFirstOrThrow({
      where: { action: 'brief.duplicate', targetId: retry.id },
    });
    expect(audit.after).toEqual({
      sourceBriefId: rejected.id,
      replacesBriefId: original.id,
    });

    // Approving the retry pauses the original.
    await briefs.updateDraft(owner.id, retry.id, {
      applicationDeadline: future().toISOString(),
    });
    await briefs.publish(owner.id, retry.id);
    await briefs.moderate(reviewer.id, retry.id, true);
    expect(
      await prisma.brief.findUniqueOrThrow({ where: { id: original.id } }),
    ).toMatchObject({ status: 'PAUSED', replacedById: retry.id });
  });

  it('still refuses to duplicate a rejected brief that was not a replacement', async () => {
    const { owner, brand } = await liveBrand();
    const rejected = await prisma.brief.create({
      data: {
        brandId: brand.id,
        title: 'Rejected brief',
        description: 'Rejected description',
        status: 'CANCELLED',
        rateAmount: 1,
      },
    });
    await expect(briefs.duplicate(owner.id, rejected.id)).rejects.toThrow(
      'replacement that was not approved',
    );
  });

  // ── The paused original ──────────────────────────────────────────────────

  it('keeps a paused brief visible to existing applicants and invitees only', async () => {
    const { owner, original } = await liveBrand();
    const applicant = await publishedCreator();
    const invitee = await publishedCreator();
    const stranger = await publishedCreator();
    await prisma.application.create({
      data: { briefId: original.id, creatorProfileId: applicant.profile.id },
    });
    await prisma.briefInvitation.create({
      data: { briefId: original.id, creatorProfileId: invitee.profile.id },
    });
    const replacement = await liveReplacement(owner.id, original.id);

    await expect(
      briefs.get(applicant.user.id, original.id),
    ).resolves.toMatchObject({ status: 'PAUSED' });
    await expect(
      briefs.get(invitee.user.id, original.id),
    ).resolves.toMatchObject({ status: 'PAUSED' });
    await expect(briefs.get(stranger.user.id, original.id)).rejects.toThrow(
      'cannot view',
    );
    // Creators never see the brand's replacement links.
    expect(await briefs.get(applicant.user.id, original.id)).not.toHaveProperty(
      'replacedBy',
    );

    // Not an opportunity for anyone new; still listed for the people already involved.
    const open = await briefs.listJobs(stranger.profile.id);
    expect(open.map((job) => job.id)).toEqual([replacement.id]);
    expect(
      (await briefs.listJobs(invitee.profile.id, 'invited')).map((j) => j.id),
    ).toEqual([original.id]);
    expect(
      (await briefs.listJobs(applicant.profile.id, 'applied')).map((j) => j.id),
    ).toEqual([original.id]);
  });

  it('accepts no new applications or invitations on a paused brief', async () => {
    const { owner, original } = await liveBrand();
    const invitee = await publishedCreator();
    const newcomer = await publishedCreator();
    await prisma.briefInvitation.create({
      data: { briefId: original.id, creatorProfileId: invitee.profile.id },
    });
    const replacement = await liveReplacement(owner.id, original.id);

    await expect(
      selection.apply(invitee.user.id, invitee.profile.id, original.id, {}),
    ).rejects.toThrow();
    await expect(
      briefs.invite(owner.id, original.id, {
        creatorProfileId: newcomer.profile.id,
      }),
    ).rejects.toThrow('no longer takes invitations');
    expect(
      await prisma.application.count({ where: { briefId: original.id } }),
    ).toBe(0);
    expect(
      await prisma.briefInvitation.count({ where: { briefId: original.id } }),
    ).toBe(1);
    // The replacement takes new work normally.
    await expect(
      selection.apply(
        newcomer.user.id,
        newcomer.profile.id,
        replacement.id,
        {},
      ),
    ).resolves.toBeDefined();
  });

  it('keeps existing offers, acceptance and campaigns working on a paused brief', async () => {
    const { owner, brand, original } = await liveBrand(500_000);
    const applicant = await publishedCreator();
    const application = await prisma.application.create({
      data: {
        briefId: original.id,
        creatorProfileId: applicant.profile.id,
        proposedRate: 150_000,
      },
    });
    const campaign = await prisma.campaign.create({
      data: {
        brandId: brand.id,
        briefId: original.id,
        title: 'Earlier campaign',
      },
    });
    await liveReplacement(owner.id, original.id);

    await selection.shortlist(owner.id, application.id);
    const accepted = await selection.accept(owner.id, application.id);

    expect(accepted.campaignId).toBeTruthy();
    const after = await prisma.brief.findUniqueOrThrow({
      where: { id: original.id },
      include: { campaigns: true },
    });
    // Accepting an existing applicant does not reopen the paused brief.
    expect(after.status).toBe('PAUSED');
    expect(after.campaigns.map((c) => c.id)).toEqual(
      expect.arrayContaining([campaign.id, accepted.campaignId]),
    );
    const obligation = await prisma.paymentObligation.findFirstOrThrow({
      where: { participant: { campaignId: accepted.campaignId } },
    });
    expect(obligation.status).toBe('COMMITTED');
  });

  it('does not let the expiry job close a paused brief', async () => {
    const { owner, original } = await liveBrand();
    await liveReplacement(owner.id, original.id);
    await prisma.brief.update({
      where: { id: original.id },
      data: { applicationDeadline: new Date(Date.now() - 1000) },
    });
    await briefs.closeExpiredBriefs();
    expect(
      (await prisma.brief.findUniqueOrThrow({ where: { id: original.id } }))
        .status,
    ).toBe('PAUSED');
  });

  // ── Closing a paused original ────────────────────────────────────────────

  it('lets the brand close a paused original for good without breaking existing work', async () => {
    const { owner, original } = await liveBrand(500_000);
    const applicant = await publishedCreator();
    const invitee = await publishedCreator();
    const stranger = await publishedCreator();
    const application = await prisma.application.create({
      data: {
        briefId: original.id,
        creatorProfileId: applicant.profile.id,
        proposedRate: 150_000,
      },
    });
    await prisma.briefInvitation.create({
      data: { briefId: original.id, creatorProfileId: invitee.profile.id },
    });
    const replacement = await liveReplacement(owner.id, original.id);

    await expect(
      briefs.closeBrief(owner.id, original.id),
    ).resolves.toMatchObject({
      status: 'CLOSED',
      replacedById: replacement.id,
    });
    expect(
      await prisma.auditEvent.count({
        where: { action: 'brief.close', targetId: original.id },
      }),
    ).toBe(1);
    // Applicants and invitees of the replaced brief still see it; nobody else does.
    await expect(
      briefs.get(applicant.user.id, original.id),
    ).resolves.toMatchObject({ status: 'CLOSED' });
    await expect(
      briefs.get(invitee.user.id, original.id),
    ).resolves.toMatchObject({ status: 'CLOSED' });
    await expect(briefs.get(stranger.user.id, original.id)).rejects.toThrow(
      'cannot view',
    );
    // Existing selection work carries on and the brief stays closed.
    await selection.shortlist(owner.id, application.id);
    const accepted = await selection.accept(owner.id, application.id);
    expect(accepted.campaignId).toBeTruthy();
    expect(await statusOf(original.id)).toBe('CLOSED');
    // Still no new applications or invitations, and the replacement is unaffected.
    await expect(
      selection.apply(invitee.user.id, invitee.profile.id, original.id, {}),
    ).rejects.toThrow();
    expect(await statusOf(replacement.id)).toBe('OPEN');
    // Closed is final.
    await expect(briefs.closeBrief(owner.id, original.id)).rejects.toThrow(
      'cannot be closed',
    );
  });

  it('keeps ordinary closed briefs hidden from their applicants, as before', async () => {
    const { owner, original } = await liveBrand();
    const applicant = await publishedCreator();
    await prisma.application.create({
      data: { briefId: original.id, creatorProfileId: applicant.profile.id },
    });
    await briefs.closeBrief(owner.id, original.id);
    await expect(briefs.get(applicant.user.id, original.id)).rejects.toThrow(
      'cannot view',
    );
  });
});
