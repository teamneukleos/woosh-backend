import { PosthogService } from '../posthog/posthog.service';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import {
  ApplicationStatus,
  BriefDistribution,
  BriefStatus,
  ConversationType,
  Prisma,
  SocialChannel,
} from '@prisma/client';
import {
  approvalLimitExceeded,
  asNumber,
  obligationBrandTotal,
  priceCommission,
} from '../common/fees';
import { hasPermission } from '../common/permissions';
import {
  canRespondToOffer,
  canWithdrawApplication,
} from '../common/work-policy';
import { WorkspaceService } from '../organisation/workspace.service';
import { applicableCommissionBps } from '../payments/commission.service';
import { WalletService } from '../payments/wallet.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PrismaService } from '../prisma/prisma.service';
import { acceptCompensation } from './accept-terms';
import type { ApplyBriefDto } from './dto/apply-brief.dto';

const ACCEPT_RATE_THRESHOLD = Number(
  process.env.WOOSH_ACCEPT_RATE_THRESHOLD ?? '500000',
);

type DeliverableSpec = {
  title?: string;
  channel?: SocialChannel;
  dueAt?: string;
  requirements?: Prisma.InputJsonValue;
};

@Injectable()
export class SelectionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly workspace: WorkspaceService,
    private readonly wallets: WalletService,
    private readonly notifications: NotificationsService,
    @Optional() private readonly posthog?: PosthogService,
  ) {}

  async apply(
    userId: string,
    creatorProfileId: string,
    briefId: string,
    input: ApplyBriefDto,
  ) {
    const [brief, creator] = await Promise.all([
      this.prisma.brief.findUnique({ where: { id: briefId } }),
      this.prisma.creatorProfile.findUnique({
        where: { id: creatorProfileId },
        include: { user: { select: { status: true, emailVerified: true } } },
      }),
    ]);
    if (!brief) throw new NotFoundException('Brief not found.');
    if (!creator) throw new NotFoundException('Creator profile not found.');
    if (!creator.user.emailVerified || creator.user.status !== 'ACTIVE') {
      throw new ForbiddenException('Verify your email before applying.');
    }
    if (creator.marketplaceStatus !== 'PUBLISHED') {
      throw new ForbiddenException(
        'Finish your profile setup before applying to this brief.',
      );
    }
    if (
      brief.status !== BriefStatus.OPEN &&
      brief.status !== BriefStatus.SELECTING
    ) {
      throw new BadRequestException('Brief is not accepting applications.');
    }
    if (brief.applicationDeadline && brief.applicationDeadline < new Date()) {
      throw new BadRequestException('The application deadline has passed.');
    }
    const acceptedCount = await this.prisma.application.count({
      where: { briefId: brief.id, status: ApplicationStatus.ACCEPTED },
    });
    if (brief.maxCreators && acceptedCount >= brief.maxCreators) {
      throw new BadRequestException(
        'This brief has filled all creator places.',
      );
    }
    if (brief.distribution === BriefDistribution.INVITE_ONLY) {
      const invited = await this.prisma.briefInvitation.findUnique({
        where: {
          briefId_creatorProfileId: { briefId: brief.id, creatorProfileId },
        },
      });
      if (
        !invited ||
        invited.status === 'DECLINED' ||
        invited.status === 'EXPIRED'
      ) {
        throw new ForbiddenException('This brief is invitation-only.');
      }
    }

    let application;
    try {
      application = await this.prisma.application.create({
        data: {
          briefId,
          creatorProfileId,
          proposedRate: input.proposedRate,
          availabilityNote: input.availabilityNote,
          answers: input.answers as Prisma.InputJsonValue | undefined,
          currency: brief.currency,
          status: ApplicationStatus.APPLIED,
        },
        include: {
          creator: true,
          brief: { include: { brand: { include: { memberships: true } } } },
        },
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException('You already applied to this brief.');
      }
      throw error;
    }

    const invitation = await this.prisma.briefInvitation.findUnique({
      where: {
        briefId_creatorProfileId: { briefId: brief.id, creatorProfileId },
      },
    });
    if (invitation) {
      await this.prisma.briefInvitation.update({
        where: { id: invitation.id },
        data: { status: 'ACCEPTED', respondedAt: new Date() },
      });
    }

    if (
      brief.rateMode === 'FIXED_NON_NEGOTIABLE' &&
      brief.rateAmount != null &&
      input.proposedRate == null
    ) {
      await this.prisma.offer.create({
        data: {
          applicationId: application.id,
          amount: brief.rateAmount,
          currency: brief.currency,
          status: 'OPEN',
          createdById: userId,
          message: 'Rate accepted as listed',
        },
      });
    } else if (input.proposedRate != null) {
      await this.prisma.offer.create({
        data: {
          applicationId: application.id,
          amount: input.proposedRate,
          currency: brief.currency,
          status: 'OPEN',
          createdById: userId,
          message: 'Creator proposed rate',
        },
      });
    }

    await this.notifications.notifyBrand(brief.brandId, {
      type: 'application.received',
      title: invitation
        ? `${application.creator.displayName} accepted your invitation`
        : 'New application',
      body: `${application.creator.displayName} applied to ${brief.title}`,
      href: `/app/briefs/${brief.id}`,
      dedupePrefix: `application-received:${application.id}`,
    });
    await this.audit(
      userId,
      'application.create',
      'Application',
      application.id,
    );
    this.posthog?.capture(
      userId,
      'brief_application_submitted',
      {
        application_id: application.id,
        brief_id: brief.id,
        brand_id: brief.brandId,
        via_invitation: Boolean(invitation),
        proposed_rate: input.proposedRate != null,
      },
      { groups: { brand: brief.brandId } },
    );
    return {
      id: application.id,
      status: application.status,
      briefId: application.briefId,
    };
  }

  async withdraw(userId: string, applicationId: string, reason?: string) {
    const { application, side } = await this.requireApplicationAccess(
      applicationId,
      userId,
    );
    if (side !== 'creator')
      throw new ForbiddenException('Creator access required.');
    if (!canWithdrawApplication(application.status)) {
      throw new BadRequestException('Application can no longer be withdrawn.');
    }
    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.offer.updateMany({
        where: { applicationId, status: { in: ['OPEN', 'COUNTERED'] } },
        data: { status: 'WITHDRAWN' },
      });
      return tx.application.update({
        where: { id: applicationId },
        data: {
          status: ApplicationStatus.WITHDRAWN,
          withdrawnAt: new Date(),
          withdrawalReason: reason,
        },
      });
    });
    await this.audit(
      userId,
      'application.withdraw',
      'Application',
      applicationId,
    );
    return updated;
  }

  async shortlist(userId: string, applicationId: string) {
    const { application, side } = await this.requireApplicationAccess(
      applicationId,
      userId,
    );
    if (side !== 'brand')
      throw new ForbiddenException('Brand access required.');
    await this.workspace.requireBrandPermission(
      userId,
      application.brief.brandId,
      'briefs.manage',
    );
    if (application.status !== ApplicationStatus.APPLIED) {
      throw new BadRequestException(
        'Only new applications can be shortlisted.',
      );
    }
    const updated = await this.prisma.application.update({
      where: { id: applicationId },
      data: { status: ApplicationStatus.SHORTLISTED },
      include: { creator: true, brief: true },
    });
    await this.ensureApplicationConversation(applicationId);
    await this.notifications.create({
      userId: updated.creator.userId,
      type: 'application.shortlisted',
      title: "You've been shortlisted",
      body: updated.brief.title,
      href: `/app/jobs/${updated.briefId}`,
      dedupeKey: `application-shortlisted:${updated.id}`,
    });
    await this.audit(
      userId,
      'application.shortlist',
      'Application',
      applicationId,
    );
    return { id: updated.id, status: updated.status };
  }

  async decline(userId: string, applicationId: string) {
    const { application, side } = await this.requireApplicationAccess(
      applicationId,
      userId,
    );
    if (side !== 'brand')
      throw new ForbiddenException('Brand access required.');
    await this.workspace.requireBrandPermission(
      userId,
      application.brief.brandId,
      'briefs.manage',
    );
    if (
      application.status !== ApplicationStatus.APPLIED &&
      application.status !== ApplicationStatus.SHORTLISTED
    ) {
      throw new BadRequestException('Application can no longer be declined.');
    }
    const updated = await this.prisma.application.update({
      where: { id: applicationId },
      data: { status: ApplicationStatus.DECLINED },
      include: { creator: true, brief: true },
    });
    await this.notifications.create({
      userId: updated.creator.userId,
      type: 'application.declined',
      title: 'Application update',
      body: `Not selected for ${updated.brief.title}`,
      href: `/app/jobs/${updated.briefId}`,
      dedupeKey: `application-declined:${updated.id}`,
    });
    await this.audit(
      userId,
      'application.decline',
      'Application',
      applicationId,
    );
    return { id: updated.id, status: updated.status };
  }

  async accept(
    userId: string,
    applicationId: string,
    /** What the brand confirmed; checked against the exact reservation. */
    expected: {
      expectedTotal?: number;
      expectedCommissionRateBps?: number;
    } = {},
  ) {
    const { application: accessApp, side } =
      await this.requireApplicationAccess(applicationId, userId);
    if (side !== 'brand')
      throw new ForbiddenException('Brand access required.');
    await this.workspace.requireBrandPermission(
      userId,
      accessApp.brief.brandId,
      'briefs.manage',
    );

    const application = await this.prisma.application.findUnique({
      where: { id: applicationId },
      include: {
        creator: true,
        brief: true,
        offers: {
          where: { status: { in: ['AGREED', 'OPEN', 'COUNTERED'] } },
          orderBy: { createdAt: 'desc' },
        },
      },
    });
    if (!application) throw new NotFoundException('Application not found.');
    if (
      application.status !== ApplicationStatus.APPLIED &&
      application.status !== ApplicationStatus.SHORTLISTED
    ) {
      throw new BadRequestException('Application can no longer be accepted.');
    }

    const terms = acceptCompensation(application);
    if (terms.awaitingAgreement) {
      throw new BadRequestException(
        'The creator must agree to the active offer first.',
      );
    }
    if (terms.amount == null) {
      throw new BadRequestException(
        'No agreed rate — accept or counter an offer first.',
      );
    }
    const rateNum = terms.amount;
    const approvalLimit = await this.assertCanAcceptRate(
      userId,
      application.brief.brandId,
      rateNum,
    );

    const specs = Array.isArray(application.brief.deliverables)
      ? (application.brief.deliverables as DeliverableSpec[])
      : [];
    const deliverableCreates =
      specs.length > 0
        ? specs.map((item) => ({
            title: item.title || 'Deliverable',
            channel: item.channel,
            dueAt: item.dueAt ? new Date(item.dueAt) : undefined,
            requirements: item.requirements,
            state: 'NOT_STARTED' as const,
          }))
        : [
            {
              title: 'Primary deliverable',
              channel: application.brief.channels[0] ?? null,
              state: 'NOT_STARTED' as const,
            },
          ];

    const campaign = await this.prisma.$transaction(async (tx) => {
      // Lock the brief first so concurrent accepts on the same brief run one at a time;
      // the place count below then sees every previously committed acceptance.
      await tx.brief.update({
        where: { id: application.briefId },
        data: {
          status:
            // Closed and paused (replaced) briefs keep their status while existing
            // applicants are still accepted; only live briefs move to SELECTING.
            application.brief.status === BriefStatus.CLOSED ||
            application.brief.status === BriefStatus.PAUSED
              ? application.brief.status
              : BriefStatus.SELECTING,
        },
      });
      const claimed = await tx.application.updateMany({
        where: {
          id: applicationId,
          status: {
            in: [ApplicationStatus.APPLIED, ApplicationStatus.SHORTLISTED],
          },
        },
        data: { status: ApplicationStatus.ACCEPTED },
      });
      if (claimed.count !== 1) {
        throw new ConflictException(
          'This application has already been accepted or closed.',
        );
      }
      if (application.brief.maxCreators != null) {
        const accepted = await tx.application.count({
          where: {
            briefId: application.briefId,
            status: ApplicationStatus.ACCEPTED,
          },
        });
        if (accepted > application.brief.maxCreators) {
          throw new BadRequestException(
            'This brief has filled all creator places.',
          );
        }
      }
      const created = await tx.campaign.create({
        data: {
          briefId: application.briefId,
          brandId: application.brief.brandId,
          title: application.brief.title,
          status: 'ACTIVE',
        },
      });
      const participant = await tx.campaignParticipant.create({
        data: {
          campaignId: created.id,
          creatorProfileId: application.creatorProfileId,
          agreedRate: rateNum,
          currency: application.currency,
        },
      });
      await tx.deliverable.createMany({
        data: deliverableCreates.map((deliverable) => ({
          ...deliverable,
          campaignId: created.id,
          campaignParticipantId: participant.id,
        })),
      });
      return tx.campaign.findUniqueOrThrow({
        where: { id: created.id },
        include: { participants: true, deliverables: true },
      });
    });

    const participant = campaign.participants[0];
    if (!participant)
      throw new BadRequestException('Campaign participant missing.');

    let obligation: Awaited<ReturnType<WalletService['commitOnAccept']>>;
    try {
      obligation = await this.wallets.commitOnAccept({
        brandId: application.brief.brandId,
        campaignParticipantId: participant.id,
        gross: rateNum,
        currency: application.currency,
        actorUserId: userId,
        approvalLimit,
        expectedTotal: expected.expectedTotal,
        expectedCommissionRateBps: expected.expectedCommissionRateBps,
      });
    } catch (error) {
      // Funds were not reserved: undo the campaign and return the application to where it was.
      await this.prisma.$transaction(async (tx) => {
        await tx.campaign.delete({ where: { id: campaign.id } });
        await tx.application.update({
          where: { id: applicationId },
          data: { status: application.status },
        });
        const stillAccepted = await tx.application.count({
          where: {
            briefId: application.briefId,
            status: ApplicationStatus.ACCEPTED,
          },
        });
        if (!stillAccepted) {
          await tx.brief.updateMany({
            where: { id: application.briefId, status: BriefStatus.SELECTING },
            data: { status: accessApp.brief.status },
          });
        }
      });
      throw error;
    }

    await this.ensureApplicationConversation(applicationId);
    await this.prisma.conversation.create({
      data: {
        type: ConversationType.CAMPAIGN,
        campaignId: campaign.id,
        messages: {
          create: {
            isSystem: true,
            body: `Campaign opened for ${application.creator.displayName}`,
          },
        },
      },
    });
    await this.notifications.create({
      userId: application.creator.userId,
      type: 'application.accepted',
      title: "You're on the campaign",
      body: application.brief.title,
      href: `/app/campaigns/${campaign.id}`,
      dedupeKey: `application-accepted:${applicationId}`,
    });
    await this.audit(
      userId,
      'application.accept',
      'Application',
      applicationId,
      {
        campaignId: campaign.id,
      },
    );
    this.posthog?.capture(
      userId,
      'creator_hired',
      {
        campaign_id: campaign.id,
        application_id: applicationId,
        brief_id: application.briefId,
        brand_id: application.brief.brandId,
        agreed_rate: rateNum,
        currency: application.currency,
        platform_fee: asNumber(obligation.platformFee) ?? 0,
      },
      { groups: { brand: application.brief.brandId } },
    );
    this.posthog?.capture(
      application.creator.userId,
      'creator_hired_received',
      {
        campaign_id: campaign.id,
        brief_id: application.briefId,
        agreed_rate: rateNum,
        currency: application.currency,
      },
    );

    return {
      campaignId: campaign.id,
      applicationId,
      agreedRate: rateNum,
      currency: application.currency,
      /** Woosh commission charged to the brand on top of agreedRate (snapshotted rate). */
      platformFee: asNumber(obligation.platformFee) ?? 0,
      platformFeeRateBps: obligation.platformFeeRateBps ?? 0,
      /** What the brand wallet was debited: agreedRate + platformFee. */
      brandTotal: obligationBrandTotal(obligation),
      deliverables: campaign.deliverables.map((row) => ({
        id: row.id,
        title: row.title,
        state: row.state,
      })),
    };
  }

  async counterOffer(
    userId: string,
    applicationId: string,
    amount: number,
    message?: string,
  ) {
    const { application, side } = await this.requireApplicationAccess(
      applicationId,
      userId,
    );
    if (side === 'brand') {
      await this.workspace.requireBrandPermission(
        userId,
        application.brief.brandId,
        'briefs.manage',
      );
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new BadRequestException('Enter a valid offer amount.');
    }
    if (!canWithdrawApplication(application.status)) {
      throw new BadRequestException('This negotiation is closed.');
    }
    const latest = await this.prisma.offer.findFirst({
      where: { applicationId, status: { in: ['OPEN', 'COUNTERED'] } },
      orderBy: { createdAt: 'desc' },
    });
    if (latest?.createdById === userId) {
      throw new BadRequestException(
        'Wait for the other party to respond to your offer.',
      );
    }
    const offer = await this.prisma.$transaction(async (tx) => {
      await tx.offer.updateMany({
        where: { applicationId, status: { in: ['OPEN', 'COUNTERED'] } },
        data: { status: 'SUPERSEDED' },
      });
      return tx.offer.create({
        data: {
          applicationId,
          amount,
          currency: application.currency,
          message: message?.trim() || undefined,
          status: 'COUNTERED',
          createdById: userId,
          previousOfferId: latest?.id,
        },
      });
    });
    const conversation =
      await this.ensureApplicationConversation(applicationId);
    await this.prisma.message.create({
      data: {
        conversationId: conversation.id,
        senderUserId: userId,
        isSystem: true,
        offerId: offer.id,
        body: `Counter-offer: ${amount} ${application.currency}${message ? ` — ${message}` : ''}`,
      },
    });
    await this.notifyOfferCounterparty(side, application, offer.id, {
      type: 'offer.countered',
      title: 'New offer to review',
      body: `${side === 'brand' ? 'The brand' : application.creator.displayName} proposed ${application.currency} ${amount.toLocaleString()} for ${application.brief.title}.`,
    });
    await this.audit(userId, 'offer.counter', 'Offer', offer.id);
    return {
      id: offer.id,
      amount,
      currency: application.currency,
      status: offer.status,
      side,
    };
  }

  async agreeOffer(userId: string, offerId: string) {
    const offer = await this.prisma.offer.findUnique({
      where: { id: offerId },
      include: {
        application: { include: { creator: true, brief: true } },
      },
    });
    if (!offer) throw new NotFoundException('Offer not found.');
    const access = await this.requireApplicationAccess(
      offer.applicationId,
      userId,
    );
    if (access.side === 'brand') {
      await this.workspace.requireBrandPermission(
        userId,
        access.application.brief.brandId,
        'briefs.manage',
      );
    }
    if (
      !canRespondToOffer({
        status: offer.status,
        offerCreatedById: offer.createdById,
        actorUserId: userId,
        applicationStatus: offer.application.status,
      })
    ) {
      throw new BadRequestException(
        'The other party cannot accept this offer now.',
      );
    }
    const updated = await this.prisma.$transaction(async (tx) => {
      const agreed = await tx.offer.updateMany({
        where: { id: offer.id, status: { in: ['OPEN', 'COUNTERED'] } },
        data: { status: 'AGREED' },
      });
      if (agreed.count !== 1)
        throw new BadRequestException('Offer has already changed.');
      await tx.offer.updateMany({
        where: {
          applicationId: offer.applicationId,
          id: { not: offer.id },
          status: { in: ['OPEN', 'COUNTERED'] },
        },
        data: { status: 'SUPERSEDED' },
      });
      return tx.offer.findUniqueOrThrow({ where: { id: offer.id } });
    });
    const conversation = await this.ensureApplicationConversation(
      offer.applicationId,
    );
    await this.prisma.message.create({
      data: {
        conversationId: conversation.id,
        senderUserId: userId,
        isSystem: true,
        offerId: offer.id,
        body: `Offer agreed at ${offer.amount} ${offer.currency}`,
      },
    });
    await this.notifyOfferCounterparty(
      access.side,
      access.application,
      offer.id,
      {
        type: 'offer.agreed',
        title: 'Offer accepted',
        body: `${access.side === 'brand' ? 'The brand' : access.application.creator.displayName} accepted ${offer.currency} ${Number(offer.amount).toLocaleString()} for ${access.application.brief.title}.`,
      },
    );
    await this.audit(userId, 'offer.accept', 'Offer', offer.id);
    return {
      id: updated.id,
      status: updated.status,
      amount: Number(updated.amount),
    };
  }

  async moderateCreator(
    adminId: string,
    creatorProfileId: string,
    approve: boolean,
    reason?: string,
  ) {
    await this.workspace.requirePlatformAdmin(adminId);
    const existing = await this.prisma.creatorProfile.findUnique({
      where: { id: creatorProfileId },
    });
    if (!existing) throw new NotFoundException('Creator profile not found.');
    const profile = await this.prisma.creatorProfile.update({
      where: { id: creatorProfileId },
      data: approve
        ? {
            marketplaceStatus: 'PUBLISHED',
            profileVisible: true,
            verifiedAt: new Date(),
            moderationNotes: null,
            avatarStatus: existing.avatarUrl
              ? 'APPROVED'
              : existing.avatarStatus,
            coverStatus: existing.coverUrl ? 'APPROVED' : existing.coverStatus,
          }
        : {
            marketplaceStatus: 'REJECTED',
            profileVisible: false,
            verifiedAt: null,
            moderationNotes: reason || 'Profile needs changes',
          },
    });
    await this.notifications.create({
      userId: profile.userId,
      type: approve ? 'creator.approved' : 'creator.rejected',
      title: approve ? 'Your creator profile is live' : 'Profile needs changes',
      body:
        reason ||
        (approve
          ? 'Brands can now discover you.'
          : 'Review the feedback and resubmit.'),
      href: '/app/profile',
    });
    await this.audit(
      adminId,
      approve ? 'creator.profile.approve' : 'creator.profile.reject',
      'CreatorProfile',
      profile.id,
      { reason },
    );
    return {
      id: profile.id,
      marketplaceStatus: profile.marketplaceStatus,
      profileVisible: profile.profileVisible,
    };
  }

  async listCreatorModeration(adminId: string) {
    await this.workspace.requirePlatformAdmin(adminId);
    const [profiles, media] = await Promise.all([
      this.prisma.creatorProfile.findMany({
        where: { marketplaceStatus: 'PENDING_REVIEW' },
        orderBy: { submittedAt: 'asc' },
        include: {
          socialAccounts: { select: { id: true, handle: true } },
          _count: { select: { portfolioItems: true, ratePackages: true } },
        },
      }),
      this.prisma.creatorPortfolioItem.findMany({
        where: { status: 'PENDING' },
        orderBy: { createdAt: 'asc' },
        include: { creator: { select: { displayName: true } } },
      }),
    ]);
    return {
      profiles: profiles.map((profile) => ({
        id: profile.id,
        displayName: profile.displayName,
        marketplaceStatus: profile.marketplaceStatus,
        submittedAt: profile.submittedAt,
        _count: profile._count,
        socialAccounts: profile.socialAccounts,
      })),
      media: media.map((item) => ({
        id: item.id,
        title: item.title,
        status: item.status,
        mediaType: item.mediaType,
        url: item.url,
        creator: { displayName: item.creator.displayName },
      })),
    };
  }

  async bootstrapAdmin(userId: string) {
    if (process.env.NODE_ENV === 'production') {
      throw new ForbiddenException(
        'Admin bootstrap is disabled in production.',
      );
    }
    const existing = await this.prisma.user.count({
      where: { isPlatformAdmin: true },
    });
    if (existing > 0) {
      throw new ConflictException('A platform admin already exists.');
    }
    await this.prisma.user.update({
      where: { id: userId },
      data: { isPlatformAdmin: true },
    });
    return {
      ok: true,
      message: 'This account is now a platform admin (local only).',
    };
  }

  /**
   * Members who cannot approve money (managers) may only accept hires whose total brand
   * commitment (creator compensation + Woosh commission) is within the manager threshold.
   * Checked here with the current rate so a refusal comes before anything is created, and
   * again by commitOnAccept against the exact snapshotted total. Returns that limit, or
   * null when the actor may approve any amount.
   */
  private async assertCanAcceptRate(
    actorId: string,
    brandId: string,
    rate: number,
  ): Promise<number | null> {
    const brand = await this.prisma.brand.findUnique({
      where: { id: brandId },
      select: { organisationId: true },
    });
    if (!brand) throw new NotFoundException('Brand not found.');
    const membership = await this.prisma.membership.findFirst({
      where: { userId: actorId, organisationId: brand.organisationId },
    });
    if (!membership) {
      const brandMem = await this.prisma.brandMembership.findFirst({
        where: { userId: actorId, brandId },
      });
      if (!brandMem) throw new ForbiddenException('Not a brand/agency member.');
      await this.assertWithinApprovalLimit(brandId, rate);
      return ACCEPT_RATE_THRESHOLD;
    }
    const canApproveMoney = hasPermission(membership.role, 'payments.approve', {
      canApprovePayments: membership.canApprovePayments,
    });
    if (canApproveMoney) return null;
    await this.assertWithinApprovalLimit(brandId, rate);
    return ACCEPT_RATE_THRESHOLD;
  }

  private async assertWithinApprovalLimit(brandId: string, rate: number) {
    const priced = priceCommission(
      rate,
      await applicableCommissionBps(this.prisma, brandId),
    );
    if (priced.brandTotal > ACCEPT_RATE_THRESHOLD) {
      throw approvalLimitExceeded(priced, ACCEPT_RATE_THRESHOLD);
    }
  }

  private async requireApplicationAccess(
    applicationId: string,
    userId: string,
  ) {
    const [actor, application] = await Promise.all([
      this.workspace.getWorkActor(userId),
      this.prisma.application.findUnique({
        where: { id: applicationId },
        include: { brief: true, creator: true },
      }),
    ]);
    if (!application) throw new NotFoundException('Application not found.');
    const side =
      actor.creatorProfileId === application.creatorProfileId
        ? 'creator'
        : actor.isPlatformAdmin ||
            actor.brandIds.includes(application.brief.brandId)
          ? 'brand'
          : null;
    if (!side)
      throw new ForbiddenException('You cannot access this application.');
    return { actor, application, side };
  }

  /** The side that did not act: the creator, or everyone who can see the brand. */
  private async notifyOfferCounterparty(
    actorSide: string,
    application: {
      id: string;
      briefId: string;
      brief: { brandId: string };
      creator: { userId: string };
    },
    offerId: string,
    input: { type: string; title: string; body: string },
  ) {
    if (actorSide === 'brand') {
      await this.notifications.create({
        ...input,
        userId: application.creator.userId,
        href: `/app/jobs/${application.briefId}`,
        dedupeKey: `${input.type}:${offerId}:${application.creator.userId}`,
      });
      return;
    }
    await this.notifications.notifyBrand(application.brief.brandId, {
      ...input,
      href: `/app/briefs/${application.briefId}`,
      dedupePrefix: `${input.type}:${offerId}`,
      excludeUserId: application.creator.userId,
    });
  }

  private async ensureApplicationConversation(applicationId: string) {
    const existing = await this.prisma.conversation.findUnique({
      where: { applicationId },
    });
    if (existing) return existing;
    return this.prisma.conversation.create({
      data: {
        type: ConversationType.APPLICATION,
        applicationId,
        messages: {
          create: {
            isSystem: true,
            body: 'Conversation started for this application.',
          },
        },
      },
    });
  }

  private async audit(
    actorId: string,
    action: string,
    targetType: string,
    targetId: string,
    after?: object,
  ) {
    await this.prisma.auditEvent.create({
      data: { actorId, action, targetType, targetId, after },
    });
  }
}
