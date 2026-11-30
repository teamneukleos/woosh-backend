jest.mock('@nestjs/schedule', () => ({
  Cron: () => () => undefined,
  CronExpression: { EVERY_MINUTE: '* * * * *' },
}));

import { WorkspaceService } from '../organisation/workspace.service';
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

/**
 * Invite and re-invite of a claimed creator against a real local Postgres
 * (TEST_DATABASE_URL). RecordingMail captures email; nothing leaves the process.
 */
describeWithDb('Brief re-invite reminders (real database)', () => {
  let prisma: PrismaService;
  let briefs: BriefsService;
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
    briefs = new BriefsService(
      prisma,
      new WorkspaceService(prisma),
      mail,
      testNotifications(prisma, mail),
    );
  });
  afterEach(() => jest.useRealTimers());

  async function setup() {
    const brand = await createFundedBrand(prisma);
    const brief = await prisma.brief.create({
      data: {
        brandId: brand.brand.id,
        title: 'Lagos launch reels',
        description: 'Three reels showing the product in daily use.',
        status: 'OPEN',
        distribution: 'INVITE_ONLY',
        channels: ['INSTAGRAM'],
        deliverables: [{ title: 'Reel', channel: 'INSTAGRAM' }],
        publishedAt: new Date(),
      },
    });
    const creator = await createCreator(prisma);
    const invite = () =>
      briefs.invite(brand.owner.id, brief.id, {
        creatorProfileId: creator.profile.id,
      });
    return { brand, brief, creator, invite };
  }

  const notificationsFor = (userId: string) =>
    prisma.notification.findMany({
      where: { userId },
      orderBy: { createdAt: 'asc' },
    });

  /** Move the clock forward without faking timers Prisma relies on. */
  function advance(ms: number) {
    const now = Date.now() + ms;
    jest.useFakeTimers({
      now,
      doNotFake: [
        'nextTick',
        'setImmediate',
        'setTimeout',
        'setInterval',
        'clearTimeout',
        'clearInterval',
        'queueMicrotask',
        'hrtime',
        'performance',
      ],
    });
  }

  it('first invite creates the invitation, notification and the original email', async () => {
    const { brief, creator, invite } = await setup();
    await invite();

    expect(await prisma.briefInvitation.count()).toBe(1);
    const rows = await notificationsFor(creator.user.id);
    expect(rows).toHaveLength(1);
    const invitationId = (await prisma.briefInvitation.findFirstOrThrow()).id;
    expect(rows[0]).toMatchObject({
      type: 'brief.invited',
      title: 'Test Brand invited you to Lagos launch reels',
      href: `/app/jobs/${brief.id}`,
      dedupeKey: `brief-invited:${invitationId}`,
    });
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0]).toMatchObject({
      to: creator.user.email,
      subject: 'Test Brand invited you to Lagos launch reels',
    });
    expect(mail.sent[0].text).toContain(
      `Open in Woosh: https://app.woosh.test/app/jobs/${brief.id}`,
    );
  });

  it('a later re-invite sends one reminder and keeps history and the invitation', async () => {
    const { brief, creator, invite } = await setup();
    await invite();
    const [original] = await notificationsFor(creator.user.id);

    advance(11 * 60 * 1000);
    await invite();

    expect(await prisma.briefInvitation.count()).toBe(1);
    const rows = await notificationsFor(creator.user.id);
    expect(rows).toHaveLength(2);
    // The original notification is untouched.
    expect(rows[0]).toEqual(original);
    expect(rows[1]).toMatchObject({
      type: 'brief.invited',
      title: 'Reminder: Test Brand invited you to Lagos launch reels',
      body: original.body,
      href: `/app/jobs/${brief.id}`,
    });
    expect(rows[1].dedupeKey).toMatch(
      new RegExp(`^${original.dedupeKey}:reminder:\\d+$`),
    );
    expect(mail.sent).toHaveLength(2);
    expect(mail.sent[1]).toMatchObject({
      to: creator.user.email,
      subject: 'Reminder: Test Brand invited you to Lagos launch reels',
    });
    expect(mail.sent[1].text).toContain(
      `https://app.woosh.test/app/jobs/${brief.id}`,
    );

    // Another, later re-invite is another deliberate action: one more reminder.
    advance(11 * 60 * 1000);
    await invite();
    expect(mail.sent).toHaveLength(3);
    expect(await prisma.briefInvitation.count()).toBe(1);
  });

  it('repeated processing of one invite action emails once', async () => {
    const { creator, invite } = await setup();
    // Double submit of the first invite.
    await Promise.all([invite(), invite()]);
    await invite();
    expect(mail.sent).toHaveLength(1);
    expect(await notificationsFor(creator.user.id)).toHaveLength(1);

    // Double submit of a re-invite: one reminder, even when processed concurrently.
    advance(11 * 60 * 1000);
    await Promise.all([invite(), invite(), invite()]);
    await invite();
    expect(mail.sent).toHaveLength(2);
    expect(await notificationsFor(creator.user.id)).toHaveLength(2);
    expect(await prisma.briefInvitation.count()).toBe(1);
  });

  it('respects recipient eligibility and email preferences for reminders', async () => {
    const { creator, invite } = await setup();
    await invite();
    expect(mail.sent).toHaveLength(1);

    await prisma.user.update({
      where: { id: creator.user.id },
      data: { emailNotifications: false },
    });
    advance(11 * 60 * 1000);
    await invite();
    // In-app reminder recorded, no email.
    expect(await notificationsFor(creator.user.id)).toHaveLength(2);
    expect(mail.sent).toHaveLength(1);

    await prisma.user.update({
      where: { id: creator.user.id },
      data: { emailNotifications: true, status: 'SUSPENDED' },
    });
    advance(11 * 60 * 1000);
    await invite();
    expect(mail.sent).toHaveLength(1);
  });

  it('a failed reminder email does not fail the invite', async () => {
    const { creator, invite } = await setup();
    await invite();
    mail.fail = true;
    advance(11 * 60 * 1000);
    await expect(invite()).resolves.toMatchObject({
      delivery: { channel: 'IN_APP', status: 'sent' },
    });
    expect(await notificationsFor(creator.user.id)).toHaveLength(2);
  });

  it('other notification dedupe keys are unchanged', async () => {
    const { creator } = await setup();
    const notifications = testNotifications(prisma, mail);
    const input = {
      userId: creator.user.id,
      type: 'application.accepted',
      title: 'Accepted',
      body: 'You were accepted.',
      dedupeKey: 'application-accepted:x',
    };
    await notifications.create(input);
    advance(60 * 60 * 1000);
    await notifications.create(input);
    expect(await notificationsFor(creator.user.id)).toHaveLength(1);
    expect(mail.sent).toHaveLength(1);
  });
});
