import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import {
  OrganisationType,
  Prisma,
  ProspectStatus,
  UserStatus,
} from '@prisma/client';
import { hash } from 'bcryptjs';
import { hashToken } from '../common/crypto/tokens';
import { NotificationsService } from '../notifications/notifications.service';
import { PrismaService } from '../prisma/prisma.service';
import type { ClaimRegisterDto } from './dto/claim-register.dto';
import { normalizeHandle } from './handle';

const PROSPECT_ALREADY_CLAIMED =
  'This creator profile has already been claimed.';
const PROFILE_ALREADY_CLAIMED =
  'Your creator profile has already claimed a different account. Contact Woosh support if this is wrong.';

type ClaimInterest = NonNullable<
  Awaited<ReturnType<ClaimService['findInterest']>>
>;

/**
 * Prospect states a claim link may complete. The lifecycle is UNCLAIMED (created or
 * seeded) → CLAIM_PENDING (a brand showed interest or invited) → CLAIMED (this
 * service). This is an allow-list, so any state added later is not claimable until
 * it is listed here. It matches the open states discovery already uses.
 */
const CLAIMABLE_PROSPECT_STATUSES: ProspectStatus[] = [
  ProspectStatus.UNCLAIMED,
  ProspectStatus.CLAIM_PENDING,
];

/** True when a P2002 error is for `field` on `model` (field list or constraint name). */
function isUniqueViolation(
  error: Prisma.PrismaClientKnownRequestError,
  model: string,
  field: string,
) {
  const meta = (error.meta ?? {}) as { modelName?: unknown; target?: unknown };
  const targets = Array.isArray(meta.target)
    ? meta.target.map(String)
    : typeof meta.target === 'string'
      ? [meta.target]
      : [];
  const constraint = `${model}_${field}_key`;
  if (targets.includes(constraint)) return true;
  return meta.modelName === model && targets.includes(field);
}

/**
 * Map the unique-constraint races a claim can hit to clear application errors. Any
 * other error, including an unrelated P2002, is returned unchanged so it is not
 * misreported.
 */
export function mapClaimError(error: unknown) {
  if (error instanceof HttpException) return error;
  if (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === 'P2002'
  ) {
    // Same creator profile claiming a second prospect at the same moment.
    if (isUniqueViolation(error, 'CreatorProspect', 'claimedProfileId')) {
      return new ConflictException(PROFILE_ALREADY_CLAIMED);
    }
    // Same email registering through two claims at the same moment.
    if (isUniqueViolation(error, 'User', 'email')) {
      return new ConflictException(
        'Account exists — sign in, then accept this claim.',
      );
    }
  }
  return error;
}

@Injectable()
export class ClaimService {
  private readonly logger = new Logger(ClaimService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
  ) {}

  async getByToken(rawToken: string) {
    const interest = await this.findInterest(rawToken);
    if (!interest) return null;
    return this.presentClaim(interest);
  }

  async registerAndClaim(rawToken: string, input: ClaimRegisterDto) {
    return this.claim(rawToken, { register: input });
  }

  async accept(rawToken: string, userId: string) {
    return this.claim(rawToken, { userId });
  }

  private async claim(
    rawToken: string,
    input: { userId?: string; register?: ClaimRegisterDto },
  ) {
    const interest = await this.findInterest(rawToken);
    if (!interest) throw new BadRequestException('Invite not found.');
    if (interest.claimTokenExpiresAt < new Date()) {
      throw new BadRequestException('Invite has expired.');
    }
    if (interest.status === 'CLAIMED' || interest.status === 'CLOSED') {
      throw new BadRequestException('Invite is no longer available.');
    }
    if (!interest.prospectId || !interest.prospect) {
      throw new BadRequestException(
        'This invite is not for an unclaimed prospect.',
      );
    }

    const prospect = interest.prospect;
    // Another brand's link must not move a prospect that someone already claimed.
    if (
      !CLAIMABLE_PROSPECT_STATUSES.includes(prospect.status) ||
      prospect.claimedProfileId
    ) {
      throw new BadRequestException(PROSPECT_ALREADY_CLAIMED);
    }
    const invitedEmail = prospect.contactEmail?.trim().toLowerCase() || null;

    let registration: {
      email: string;
      name: string;
      passwordHash: string;
      verified: boolean;
    } | null = null;
    if (!input.userId) {
      if (!input.register) {
        throw new BadRequestException('Registration details required.');
      }
      const email = input.register.email.toLowerCase().trim();
      if (invitedEmail && invitedEmail !== email) {
        throw new BadRequestException(
          'Use the email address that received this claim invite.',
        );
      }
      const existing = await this.prisma.user.findUnique({ where: { email } });
      if (existing) {
        throw new ConflictException(
          'Account exists — sign in, then accept this claim.',
        );
      }
      registration = {
        email,
        name: input.register.name.trim(),
        passwordHash: await hash(input.register.password, 12),
        verified: Boolean(invitedEmail),
      };
    } else {
      await this.assertCanClaimSignedIn(input.userId, invitedEmail);
    }

    // Every database change for the claim happens here, or not at all. The
    // conditional updates make a second, concurrent claim of the same prospect (or
    // the same link) find nothing to update and roll back.
    let committed: Awaited<ReturnType<ClaimService['claimInTransaction']>>;
    try {
      committed = await this.prisma.$transaction(
        (tx) =>
          this.claimInTransaction(tx, {
            interest,
            prospect,
            userId: input.userId ?? null,
            registration,
          }),
        { maxWait: 10_000, timeout: 20_000 },
      );
    } catch (error) {
      const mapped = mapClaimError(error);
      if (
        mapped === error &&
        error instanceof Prisma.PrismaClientKnownRequestError
      ) {
        // Constraint/field names only; no user data.
        this.logger.error(
          `Claim failed with unmapped database error ${error.code} (${JSON.stringify(error.meta ?? {})})`,
        );
      }
      throw mapped;
    }

    const { user, profile, conversation, attachedBriefs } = committed;
    // Notifications are written after commit so a failed claim never notifies anyone.
    // A notification failure does not undo a claim that has already succeeded.
    await this.notifyAfterClaim({
      interest,
      prospect,
      user,
      profile,
      attachedBriefs,
    });

    return {
      ok: true,
      creatorProfileId: profile.id,
      conversationId: conversation.id,
      emailVerified: Boolean(user.emailVerified),
      message: user.emailVerified
        ? 'Profile claimed. Sign in to continue.'
        : 'Profile claimed. Verify your email before signing in.',
    };
  }

  /** Signed-in claims: same email rule as registration, creators only, one prospect each. */
  private async assertCanClaimSignedIn(
    userId: string,
    invitedEmail: string | null,
  ) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        email: true,
        creatorProfile: { select: { id: true } },
        memberships: { select: { organisation: { select: { type: true } } } },
        brandMemberships: { select: { brandId: true } },
      },
    });
    if (!user) throw new UnauthorizedException();
    if (invitedEmail && user.email.trim().toLowerCase() !== invitedEmail) {
      throw new ForbiddenException(
        'Sign in with the email address that received this claim invite.',
      );
    }
    const brandOrAgency =
      user.brandMemberships.length > 0 ||
      user.memberships.some(
        (membership) =>
          membership.organisation.type === OrganisationType.BRAND ||
          membership.organisation.type === OrganisationType.AGENCY,
      );
    if (brandOrAgency) {
      throw new ForbiddenException(
        'Brand and agency accounts cannot claim creator profiles. Sign out and claim with a creator account.',
      );
    }
    if (user.creatorProfile) {
      const alreadyClaimed = await this.prisma.creatorProspect.findUnique({
        where: { claimedProfileId: user.creatorProfile.id },
        select: { id: true },
      });
      if (alreadyClaimed) throw new ConflictException(PROFILE_ALREADY_CLAIMED);
    }
  }

  private async claimInTransaction(
    tx: Prisma.TransactionClient,
    input: {
      interest: ClaimInterest;
      prospect: NonNullable<ClaimInterest['prospect']>;
      userId: string | null;
      registration: {
        email: string;
        name: string;
        passwordHash: string;
        verified: boolean;
      } | null;
    },
  ) {
    const { interest, prospect, registration } = input;

    let userId = input.userId;
    if (!userId) {
      const created = await tx.user.create({
        data: {
          email: registration!.email,
          name: registration!.name,
          passwordHash: registration!.passwordHash,
          status: registration!.verified
            ? UserStatus.ACTIVE
            : UserStatus.PENDING_VERIFICATION,
          emailVerified: registration!.verified ? new Date() : null,
          creatorProfile: {
            create: {
              displayName: prospect.displayName || registration!.name,
              locationCountry: prospect.locationCountry,
              locationCity: prospect.locationCity,
              categories: prospect.categories,
            },
          },
        },
      });
      userId = created.id;
    }

    const user = await tx.user.findUnique({
      where: { id: userId },
      include: { creatorProfile: true },
    });
    if (!user) throw new UnauthorizedException();

    let profile = user.creatorProfile;
    if (!profile) {
      profile = await tx.creatorProfile.create({
        data: {
          userId: user.id,
          displayName: prospect.displayName || user.name || 'Creator',
          locationCountry: prospect.locationCountry,
          locationCity: prospect.locationCity,
          categories: prospect.categories,
        },
      });
    }

    // Conditional: only an unclaimed prospect, and only this still-open link. A
    // concurrent claim waits on the row lock, then matches zero rows here.
    const claimedProspect = await tx.creatorProspect.updateMany({
      where: {
        id: prospect.id,
        status: { in: CLAIMABLE_PROSPECT_STATUSES },
        claimedProfileId: null,
      },
      data: { status: ProspectStatus.CLAIMED, claimedProfileId: profile.id },
    });
    if (claimedProspect.count === 0) {
      throw new BadRequestException(PROSPECT_ALREADY_CLAIMED);
    }
    const claimedInterest = await tx.brandInterest.updateMany({
      where: {
        id: interest.id,
        status: { in: ['OPEN', 'INVITED'] },
        claimTokenExpiresAt: { gte: new Date() },
      },
      data: { status: 'CLAIMED', creatorProfileId: profile.id },
    });
    if (claimedInterest.count === 0) {
      throw new BadRequestException('Invite is no longer available.');
    }
    // Other brands' links for this prospect can no longer be used.
    await tx.brandInterest.updateMany({
      where: {
        prospectId: prospect.id,
        id: { not: interest.id },
        status: { in: ['OPEN', 'INVITED'] },
      },
      data: { status: 'CLOSED' },
    });

    const handle = normalizeHandle(prospect.handle);
    await tx.socialAccount.upsert({
      where: {
        channel_externalId: { channel: prospect.channel, externalId: handle },
      },
      create: {
        creatorProfileId: profile.id,
        channel: prospect.channel,
        externalId: handle,
        handle,
        status: 'PENDING',
      },
      update: {
        creatorProfileId: profile.id,
        handle,
        status: 'PENDING',
      },
    });

    const conversation = await tx.conversation.create({
      data: {
        type: 'SUPPORT',
        brandId: interest.brandId,
        creatorProfileId: profile.id,
        messages: {
          create: {
            isSystem: true,
            body: `${profile.displayName} claimed @${prospect.handle} after interest from ${interest.brand.name}.`,
          },
        },
      },
    });
    await tx.message.create({
      data: {
        conversationId: conversation.id,
        senderUserId: interest.createdById,
        body:
          interest.message ||
          `Hi ${profile.displayName} — thanks for joining Woosh. Let's talk.`,
      },
    });

    const rosterItems = await tx.creatorListItem.findMany({
      where: { prospectId: prospect.id, creatorProfileId: null },
    });
    for (const item of rosterItems) {
      const already = await tx.creatorListItem.findFirst({
        where: {
          listId: item.listId,
          creatorProfileId: profile.id,
          NOT: { id: item.id },
        },
      });
      if (already) {
        await tx.creatorListItem.delete({ where: { id: item.id } });
        continue;
      }
      await tx.creatorListItem.update({
        where: { id: item.id },
        data: { creatorProfileId: profile.id },
      });
    }

    const pendingBriefs = await tx.briefInvitation.findMany({
      where: { prospectId: prospect.id },
      include: { brief: { include: { brand: { select: { name: true } } } } },
    });
    const attachedBriefs: typeof pendingBriefs = [];
    for (const pending of pendingBriefs) {
      const already = await tx.briefInvitation.findFirst({
        where: {
          briefId: pending.briefId,
          creatorProfileId: profile.id,
          NOT: { id: pending.id },
        },
      });
      if (already) {
        await tx.briefInvitation.delete({ where: { id: pending.id } });
        continue;
      }
      if (!pending.creatorProfileId) {
        await tx.briefInvitation.update({
          where: { id: pending.id },
          data: { creatorProfileId: profile.id },
        });
      }
      attachedBriefs.push(pending);
    }

    await tx.auditEvent.create({
      data: {
        actorId: user.id,
        action: 'prospect.claim',
        targetType: 'CreatorProspect',
        targetId: prospect.id,
        after: { creatorProfileId: profile.id, brandInterestId: interest.id },
      },
    });

    return { user, profile, conversation, attachedBriefs };
  }

  private async notifyAfterClaim(input: {
    interest: ClaimInterest;
    prospect: NonNullable<ClaimInterest['prospect']>;
    user: { id: string };
    profile: { id: string; displayName: string };
    attachedBriefs: Array<{
      id: string;
      brief: { id: string; title: string; brand: { name: string } };
    }>;
  }) {
    const { interest, prospect, user, profile, attachedBriefs } = input;
    // Each notification is attempted on its own: one failing never skips the rest,
    // and none of them can undo the committed claim.
    await this.notifySafely('prospect.claimed', prospect.id, {
      userId: interest.createdById,
      type: 'prospect.claimed',
      title: `@${prospect.handle} claimed their profile`,
      body: `${profile.displayName} is now on Woosh and ready to message.`,
      href: '/app/messages',
      dedupeKey: `prospect-claimed:${prospect.id}:${interest.createdById}`,
    });
    for (const pending of attachedBriefs) {
      await this.notifySafely('brief.invited', prospect.id, {
        userId: user.id,
        type: 'brief.invited',
        title: `${pending.brief.brand.name} invited you to ${pending.brief.title}`,
        body: `${pending.brief.brand.name} invited you to “${pending.brief.title}”. Finish your profile setup before you can apply.`,
        href: `/app/jobs/${pending.brief.id}`,
        dedupeKey: `brief-invite:${pending.id}:${profile.id}`,
        // They are claiming right now and the claim email already named this brief.
        email: false,
      });
    }
    await this.notifySafely('claim.complete', prospect.id, {
      userId: user.id,
      type: 'claim.complete',
      title: 'Welcome to Woosh',
      body: attachedBriefs.length
        ? `You claimed @${prospect.handle}. Finish your profile setup before you can take the invited brief.`
        : `You claimed @${prospect.handle}. ${interest.brand.name} is waiting to chat.`,
      href: attachedBriefs.length ? '/app/profile' : '/app/messages',
    });
  }

  private async notifySafely(
    kind: string,
    prospectId: string,
    notification: Parameters<NotificationsService['create']>[0],
  ) {
    try {
      await this.notifications.create(notification);
    } catch (error) {
      this.logger.error(
        `Claim notification ${kind} failed for prospect ${prospectId}`,
        error instanceof Error ? error.stack : undefined,
      );
    }
  }

  private findInterest(rawToken: string) {
    return this.prisma.brandInterest.findUnique({
      where: { claimToken: hashToken(rawToken) },
      include: {
        brand: { select: { id: true, name: true } },
        prospect: true,
        creatorProfile: { select: { id: true, displayName: true } },
      },
    });
  }

  private presentClaim(interest: ClaimInterest) {
    const expired = interest.claimTokenExpiresAt < new Date();
    const claimed = interest.status === 'CLAIMED';
    return {
      brand: interest.brand,
      prospect: interest.prospect
        ? {
            id: interest.prospect.id,
            channel: interest.prospect.channel,
            handle: interest.prospect.handle,
            displayName: interest.prospect.displayName,
            status: interest.prospect.status,
          }
        : null,
      creatorProfile: interest.creatorProfile,
      status: interest.status,
      expiresAt: interest.claimTokenExpiresAt,
      expired,
      claimed,
      available: !expired && !claimed && interest.status !== 'CLOSED',
    };
  }
}
