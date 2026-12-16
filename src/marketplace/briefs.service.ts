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
  BriefInvitation,
  BriefStatus,
  Prisma,
  ProspectStatus,
  RateMode,
  SocialChannel,
} from '@prisma/client';
import { Cron, CronExpression } from '@nestjs/schedule';
import { issueClaimToken, recoverClaimToken } from '../creator/claim-link';
import { MailService } from '../mail/mail.service';
import { claimInviteMessage } from '../mail/templates';
import { asNumber } from '../common/fees';
import {
  type BrandPaymentBreakdown,
  quotedBreakdown,
  reservedBreakdown,
} from '../payments/brand-breakdown';
import { applicableCommissionBps } from '../payments/commission.service';
import { scoreBriefFit } from '../common/matching';
import { automatedBriefChecks, moderationPath } from '../common/trust';
import { WorkspaceService } from '../organisation/workspace.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  EMAIL_AUDIT_ACTION,
  deriveOutreach,
  hasContactEmail,
  loadOutreachEvents,
  type EmailResult,
} from './outreach';
import { acceptCompensation, type AcceptCompensation } from './accept-terms';
import type { CreateBriefDto } from './dto/create-brief.dto';
import type { UpdateBriefDraftDto } from './dto/update-brief.dto';

/** How a brief invitation reached (or will reach) the creator. */
export type InviteDelivery =
  | { channel: 'IN_APP'; status: 'sent' }
  | { channel: 'EMAIL'; status: EmailResult }
  | { channel: 'ADMIN_OUTREACH'; status: 'pending' };

/**
 * Re-inviting a creator who was already notified sends a reminder, at most one per
 * window: a double submit or a retried request inside it is the same invite action.
 */
const REINVITE_REMINDER_WINDOW_MS = 10 * 60 * 1000;

/** Published briefs a brand can duplicate to make a changed version. */
const DUPLICABLE_STATUSES: BriefStatus[] = [
  BriefStatus.OPEN,
  BriefStatus.SELECTING,
  BriefStatus.PAUSED,
  BriefStatus.CLOSED,
];
const LIVE_STATUSES: BriefStatus[] = [BriefStatus.OPEN, BriefStatus.SELECTING];
const BRIEF_LINK_SELECT = {
  id: true,
  title: true,
  status: true,
  publishedAt: true,
  createdAt: true,
} as const;

/** Prisma JSON input from a stored JSON value (null stays unset). */
function jsonInput(value: Prisma.JsonValue | null) {
  return value === null ? undefined : (value as Prisma.InputJsonValue);
}

/** Deadline input as create() always parsed it: a bare date means the end of that day. */
function parseDeadline(value: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? new Date(`${value}T23:59:59.999`)
    : new Date(value);
}

type ApplicationQuote = BrandPaymentBreakdown & {
  compensationBasis: AcceptCompensation['basis'];
  awaitingAgreement: boolean;
};

/**
 * What accepting this application would reserve now: the same compensation rule as accept
 * (acceptCompensation) priced at the given rate by the single commission calculation.
 * Brand-facing only. Null when no compensation is known yet.
 */
function quoteApplication(
  application: {
    currency: string;
    proposedRate: Prisma.Decimal | null;
    offers: ReadonlyArray<{
      status: string;
      amount: Prisma.Decimal;
      createdAt: Date;
    }>;
  },
  briefRateAmount: Prisma.Decimal | null,
  rateBps: number,
): ApplicationQuote | null {
  const terms = acceptCompensation({
    offers: application.offers,
    proposedRate: application.proposedRate,
    brief: { rateAmount: briefRateAmount },
  });
  if (terms.amount == null) return null;
  return {
    ...quotedBreakdown(terms.amount, rateBps, application.currency),
    compensationBasis: terms.basis,
    awaitingAgreement: terms.awaitingAgreement,
  };
}

@Injectable()
export class BriefsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly workspace: WorkspaceService,
    private readonly mail: MailService,
    private readonly notifications: NotificationsService,
    @Optional() private readonly posthog?: PosthogService,
  ) {}
  @Cron(CronExpression.EVERY_MINUTE)
  async closeExpiredBriefs() {
    const now = new Date();

    await this.prisma.brief.updateMany({
      where: {
        status: { in: [BriefStatus.OPEN, BriefStatus.SELECTING] },
        applicationDeadline: { lt: now },
      },
      data: {
        status: BriefStatus.CLOSED,
      },
    });
  }

  async create(userId: string, input: CreateBriefDto, headerBrandId?: string) {
    const brandId = input.brandId || headerBrandId;
    if (!brandId) {
      throw new BadRequestException(
        'Select a brand first (brandId or X-Brand-Id).',
      );
    }
    await this.workspace.requireBrandPermission(
      userId,
      brandId,
      'briefs.manage',
    );
    this.assertRates(input);

    const brief = await this.prisma.brief.create({
      data: {
        brandId,
        title: input.title.trim(),
        description: input.description,
        objective: input.objective,
        category: input.category,
        distribution:
          (input.distribution as BriefDistribution) ?? BriefDistribution.OPEN,
        rateMode: (input.rateMode as RateMode) ?? RateMode.FIXED_NON_NEGOTIABLE,
        rateAmount: input.rateAmount,
        rateMin: input.rateMin,
        rateMax: input.rateMax,
        currency: input.currency ?? 'NGN',
        channels: (input.channels as SocialChannel[]) ?? [],
        deliverables: input.deliverables as Prisma.InputJsonValue | undefined,
        applicationDeadline: input.applicationDeadline
          ? parseDeadline(input.applicationDeadline)
          : undefined,
        maxCreators: input.maxCreators,
        eligibility: input.eligibility as Prisma.InputJsonValue | undefined,
        rights: input.rights as Prisma.InputJsonValue | undefined,
        timing: input.timing as Prisma.InputJsonValue | undefined,
        status: BriefStatus.DRAFT,
      },
    });
    await this.audit(userId, 'brief.create', 'Brief', brief.id);
    this.posthog?.capture(
      userId,
      'brief_created',
      {
        brief_id: brief.id,
        brand_id: brief.brandId,
        rate_mode: brief.rateMode,
        currency: brief.currency,
        channels: brief.channels,
      },
      { groups: { brand: brief.brandId } },
    );
    return this.presentBrief(brief);
  }

  /**
   * Copy a published brief into a new DRAFT that will replace it. Only the brief's own
   * content is copied; invitations, applications, offers, campaigns and history stay
   * with the original, which is not changed at all.
   */
  async duplicate(userId: string, briefId: string) {
    const source = await this.prisma.brief.findUnique({
      where: { id: briefId },
    });
    if (!source) throw new NotFoundException('Brief not found.');
    await this.workspace.requireBrandPermission(
      userId,
      source.brandId,
      'briefs.manage',
    );
    // A replacement that was not approved can be revised: the new draft takes its
    // content and still replaces the same original brief.
    const rejectedReplacement =
      source.status === BriefStatus.CANCELLED && source.duplicatedFromId
        ? source.duplicatedFromId
        : null;
    if (!DUPLICABLE_STATUSES.includes(source.status) && !rejectedReplacement) {
      throw new BadRequestException(
        source.status === BriefStatus.DRAFT
          ? 'This brief is still a draft. Edit it instead of duplicating it.'
          : 'Only published briefs, or a replacement that was not approved, can be duplicated.',
      );
    }

    const copy = await this.prisma.brief.create({
      data: {
        brandId: source.brandId,
        title: source.title,
        internalReference: source.internalReference,
        objective: source.objective,
        description: source.description,
        category: source.category,
        distribution: source.distribution,
        rateMode: source.rateMode,
        rateAmount: source.rateAmount,
        rateMin: source.rateMin,
        rateMax: source.rateMax,
        currency: source.currency,
        channels: source.channels,
        eligibility: jsonInput(source.eligibility),
        deliverables: jsonInput(source.deliverables),
        rights: jsonInput(source.rights),
        timing: jsonInput(source.timing),
        screeningQuestions: jsonInput(source.screeningQuestions),
        maxCreators: source.maxCreators,
        // The old deadline is usually past (and the minute cron would close the copy).
        applicationDeadline: null,
        status: BriefStatus.DRAFT,
        publishedAt: null,
        duplicatedFromId: rejectedReplacement ?? source.id,
      },
    });
    await this.audit(userId, 'brief.duplicate', 'Brief', copy.id, {
      sourceBriefId: source.id,
      ...(rejectedReplacement ? { replacesBriefId: rejectedReplacement } : {}),
    });
    return this.presentBrief(copy);
  }

  /**
   * Edit a DRAFT. Published, pending and closed briefs are never edited. Only the fields
   * sent change; the write only applies if the brief is still the same draft.
   */
  async updateDraft(
    userId: string,
    briefId: string,
    input: UpdateBriefDraftDto,
  ) {
    const current = await this.prisma.brief.findUnique({
      where: { id: briefId },
    });
    if (!current) throw new NotFoundException('Brief not found.');
    await this.workspace.requireBrandPermission(
      userId,
      current.brandId,
      'briefs.manage',
    );
    if (current.status !== BriefStatus.DRAFT) {
      throw new BadRequestException(
        'Only draft briefs can be edited. Duplicate a published brief to change it.',
      );
    }
    if (
      input.expectedUpdatedAt &&
      new Date(input.expectedUpdatedAt).getTime() !==
        current.updatedAt.getTime()
    ) {
      throw new ConflictException(
        'This draft changed since you opened it. Reload and try again.',
      );
    }

    const has = (key: keyof UpdateBriefDraftDto) =>
      Object.prototype.hasOwnProperty.call(input, key) &&
      input[key] !== undefined;
    for (const key of [
      'title',
      'description',
      'distribution',
      'rateMode',
      'currency',
      'channels',
    ] as const) {
      if (has(key) && input[key] === null) {
        throw new BadRequestException(`${key} cannot be empty.`);
      }
    }

    const rate = (key: 'rateAmount' | 'rateMin' | 'rateMax') =>
      has(key) ? (input[key] ?? null) : asNumber(current[key]);
    const rates = {
      rateMode: has('rateMode') ? input.rateMode : current.rateMode,
      rateAmount: rate('rateAmount') ?? undefined,
      rateMin: rate('rateMin') ?? undefined,
      rateMax: rate('rateMax') ?? undefined,
    };
    this.assertRates(rates as CreateBriefDto);

    const json = (value: unknown) =>
      value === null ? Prisma.DbNull : (value as Prisma.InputJsonValue);
    const data: Prisma.BriefUpdateManyMutationInput = {
      ...(has('title') ? { title: input.title!.trim() } : {}),
      ...(has('description') ? { description: input.description } : {}),
      ...(has('objective') ? { objective: input.objective ?? null } : {}),
      ...(has('category') ? { category: input.category ?? null } : {}),
      ...(has('distribution') ? { distribution: input.distribution } : {}),
      ...(has('rateMode') ? { rateMode: input.rateMode } : {}),
      ...(has('rateAmount') ? { rateAmount: input.rateAmount ?? null } : {}),
      ...(has('rateMin') ? { rateMin: input.rateMin ?? null } : {}),
      ...(has('rateMax') ? { rateMax: input.rateMax ?? null } : {}),
      ...(has('currency') ? { currency: input.currency } : {}),
      ...(has('channels') ? { channels: input.channels } : {}),
      ...(has('deliverables')
        ? { deliverables: json(input.deliverables) }
        : {}),
      ...(has('eligibility') ? { eligibility: json(input.eligibility) } : {}),
      ...(has('rights') ? { rights: json(input.rights) } : {}),
      ...(has('timing') ? { timing: json(input.timing) } : {}),
      ...(has('maxCreators') ? { maxCreators: input.maxCreators ?? null } : {}),
      ...(has('applicationDeadline')
        ? {
            applicationDeadline: input.applicationDeadline
              ? parseDeadline(input.applicationDeadline)
              : null,
          }
        : {}),
    };

    // Same draft, same version: a concurrent edit or submit makes this match nothing.
    const updated = await this.prisma.brief.updateMany({
      where: {
        id: current.id,
        status: BriefStatus.DRAFT,
        updatedAt: current.updatedAt,
      },
      data,
    });
    if (updated.count !== 1) {
      throw new ConflictException(
        'This draft changed or was submitted while you were editing. Reload and try again.',
      );
    }
    await this.audit(userId, 'brief.update_draft', 'Brief', current.id, {
      fields: Object.keys(data),
    });
    return this.presentBrief(
      await this.prisma.brief.findUniqueOrThrow({ where: { id: current.id } }),
    );
  }

  async publish(userId: string, briefId: string) {
    const brief = await this.prisma.brief.findUnique({
      where: { id: briefId },
      include: { brand: { include: { organisation: true } } },
    });
    if (!brief) throw new NotFoundException('Brief not found.');
    await this.workspace.requireBrandPermission(
      userId,
      brief.brandId,
      'briefs.manage',
    );
    if (
      brief.status !== BriefStatus.DRAFT &&
      brief.status !== BriefStatus.PENDING_MODERATION
    ) {
      throw new BadRequestException(
        'Brief cannot be published from the current status.',
      );
    }
    if (brief.applicationDeadline && brief.applicationDeadline <= new Date()) {
      // It would go live and be closed by the expiry job straight away.
      throw new BadRequestException(
        'Set an application deadline in the future before publishing.',
      );
    }

    const priorPublishedBriefs = await this.prisma.brief.count({
      where: {
        id: { not: brief.id },
        brand: { organisationId: brief.brand.organisationId },
        status: {
          in: [
            BriefStatus.OPEN,
            BriefStatus.SELECTING,
            BriefStatus.PAUSED,
            BriefStatus.CLOSED,
          ],
        },
      },
    });
    const checks = automatedBriefChecks({
      title: brief.title,
      description: brief.description,
      category: brief.category,
      currency: brief.currency,
      rates: [
        brief.rateAmount ? Number(brief.rateAmount) : null,
        brief.rateMin ? Number(brief.rateMin) : null,
        brief.rateMax ? Number(brief.rateMax) : null,
      ],
    });
    const path = moderationPath({
      orgVerified: Boolean(brief.brand.organisation.verifiedAt),
      isFirstCampaign: priorPublishedBriefs === 0,
      rateAnomaly: checks.rateAnomaly,
      prohibitedCategory: checks.prohibitedCategory,
      isReplacement: Boolean(brief.duplicatedFromId),
    });
    const nextStatus =
      path === 'auto_publish'
        ? BriefStatus.OPEN
        : BriefStatus.PENDING_MODERATION;

    // Only the version that was checked: a concurrent draft edit makes this match nothing.
    const written = await this.prisma.brief.updateMany({
      where: { id: briefId, status: brief.status, updatedAt: brief.updatedAt },
      data: {
        status: nextStatus,
        publishedAt:
          nextStatus === BriefStatus.OPEN ? new Date() : brief.publishedAt,
      },
    });
    if (written.count !== 1) {
      throw new ConflictException(
        'This brief changed while submitting. Reload and try again.',
      );
    }
    const updated = await this.prisma.brief.findUniqueOrThrow({
      where: { id: briefId },
    });
    await this.audit(
      userId,
      nextStatus === BriefStatus.OPEN
        ? 'brief.publish'
        : 'brief.submit_moderation',
      'Brief',
      briefId,
      {
        status: nextStatus,
        moderationPath: path,
        prohibitedTerms: checks.prohibitedTerms,
        ...(brief.duplicatedFromId
          ? { replacementFor: brief.duplicatedFromId }
          : {}),
      },
    );
    this.posthog?.capture(
      userId,
      'brief_published',
      {
        brief_id: briefId,
        brand_id: brief.brandId,
        status: nextStatus,
        moderation_path: path,
        is_replacement: Boolean(brief.duplicatedFromId),
      },
      { groups: { brand: brief.brandId } },
    );
    return {
      ...this.presentBrief(updated),
      moderationPath: path,
      message:
        nextStatus === BriefStatus.OPEN
          ? 'Brief is open for applications.'
          : brief.duplicatedFromId
            ? 'Replacement queued for admin review. The original stays open until the replacement is live.'
            : 'Queued for admin review (first brief, unverified org, or flagged copy).',
    };
  }

  async listForBrand(userId: string, brandId?: string) {
    if (!brandId) {
      const actor = await this.workspace.getWorkActor(userId);
      if (!actor.isPlatformAdmin) {
        throw new BadRequestException(
          'Select a brand first (brandId or X-Brand-Id).',
        );
      }
      const briefs = await this.prisma.brief.findMany({
        include: {
          _count: { select: { applications: true } },
          brand: { select: { id: true, name: true } },
        },
        orderBy: { updatedAt: 'desc' },
        take: 200,
      });
      return briefs.map((brief) => ({
        ...this.presentBrief(brief),
        applicationCount: brief._count.applications,
        brand: brief.brand,
      }));
    }
    await this.workspace.requireBrandAccess(userId, brandId);
    const briefs = await this.prisma.brief.findMany({
      where: { brandId },
      include: {
        _count: { select: { applications: true } },
        brand: { select: { id: true, name: true } },
      },
      orderBy: { updatedAt: 'desc' },
    });
    return briefs.map((brief) => ({
      ...this.presentBrief(brief),
      applicationCount: brief._count.applications,
      brand: brief.brand,
    }));
  }

  async listActiveApplications(userId: string, brandId?: string) {
    if (!brandId) {
      throw new BadRequestException(
        'Select a brand first (brandId or X-Brand-Id).',
      );
    }
    await this.workspace.requireBrandAccess(userId, brandId);
    const applications = await this.prisma.application.findMany({
      where: {
        brief: { brandId },
        status: {
          in: [ApplicationStatus.APPLIED, ApplicationStatus.SHORTLISTED],
        },
      },
      include: {
        creator: {
          select: {
            id: true,
            displayName: true,
            avatarUrl: true,
            avatarStatus: true,
          },
        },
        brief: {
          select: { id: true, title: true, status: true, rateAmount: true },
        },
        offers: { select: { status: true, amount: true, createdAt: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
    // Brand-only list: what accepting each creator would reserve, at the current rate.
    const rateBps = await applicableCommissionBps(this.prisma, brandId);
    return applications.map((application) => ({
      id: application.id,
      status: application.status,
      proposedRate: asNumber(application.proposedRate),
      currency: application.currency,
      createdAt: application.createdAt,
      creator: application.creator,
      brief: {
        id: application.brief.id,
        title: application.brief.title,
        status: application.brief.status,
      },
      brandPayment: quoteApplication(
        application,
        application.brief.rateAmount,
        rateBps,
      ),
    }));
  }

  /**
   * The current global commission rate, for brands planning a brief (e.g. the brief
   * composer's fee disclosure). Brand/agency members and platform admins only: creators
   * never see the commission charged to brands.
   */
  async commissionPolicy(userId: string) {
    const actor = await this.workspace.getWorkActor(userId);
    if (!actor.isPlatformAdmin && actor.brandIds.length === 0) {
      throw new ForbiddenException('Brand access required.');
    }
    const brandId = actor.brandIds[0] ?? '';
    return {
      commissionRateBps: await applicableCommissionBps(this.prisma, brandId),
    };
  }

  async get(userId: string, briefId: string) {
    const actor = await this.workspace.getWorkActor(userId);
    const access = await this.prisma.brief.findUnique({
      where: { id: briefId },
      select: {
        brandId: true,
        status: true,
        distribution: true,
        replacedById: true,
        invitations: actor.creatorProfileId
          ? {
              where: { creatorProfileId: actor.creatorProfileId },
              select: { id: true },
            }
          : false,
        applications: actor.creatorProfileId
          ? {
              where: { creatorProfileId: actor.creatorProfileId },
              select: { id: true },
            }
          : false,
      },
    });
    if (!access) throw new NotFoundException('Brief not found.');
    const brandAccess =
      actor.isPlatformAdmin || actor.brandIds.includes(access.brandId);
    const invited = Boolean(access.invitations && access.invitations.length);
    const applied = Boolean(access.applications && access.applications.length);
    const live = LIVE_STATUSES.includes(access.status);
    // A replaced brief (paused, or closed afterwards) stays visible only to creators
    // already involved, so existing applicants and invitees keep access.
    const replaced =
      access.status === BriefStatus.PAUSED ||
      (access.status === BriefStatus.CLOSED && Boolean(access.replacedById));
    const creatorAccess =
      Boolean(actor.creatorProfileId) &&
      ((live &&
        (access.distribution !== BriefDistribution.INVITE_ONLY || invited)) ||
        (replaced && (invited || applied)));
    if (!brandAccess && !creatorAccess) {
      throw new ForbiddenException('You cannot view this brief.');
    }

    const brief = await this.prisma.brief.findUniqueOrThrow({
      where: { id: briefId },
      include: {
        brand: { select: { id: true, name: true } },
        invitations: {
          where:
            !brandAccess && actor.creatorProfileId
              ? { creatorProfileId: actor.creatorProfileId }
              : undefined,
          include: {
            creator: { select: { id: true, displayName: true } },
            prospect: {
              select: {
                id: true,
                handle: true,
                displayName: true,
                status: true,
                contactEmail: true,
              },
            },
          },
          orderBy: { createdAt: 'desc' },
        },
        applications: {
          where:
            !brandAccess && actor.creatorProfileId
              ? { creatorProfileId: actor.creatorProfileId }
              : undefined,
          include: {
            creator: {
              select: { id: true, displayName: true, marketplaceStatus: true },
            },
            offers: { orderBy: { createdAt: 'desc' } },
          },
          orderBy: { createdAt: 'desc' },
        },
      },
    });
    // Brand view: outreach state for invitations to unclaimed prospects. The prospect's
    // contact email only decides the state and is never returned.
    const prospectInviteIds = brandAccess
      ? brief.invitations.filter((row) => row.prospectId).map((row) => row.id)
      : [];
    const outreachEvents = await loadOutreachEvents(
      this.prisma,
      prospectInviteIds,
    );
    const invitations = brief.invitations.map(({ prospect, ...row }) => {
      const presentedProspect = prospect
        ? {
            id: prospect.id,
            handle: prospect.handle,
            displayName: prospect.displayName,
          }
        : null;
      if (!brandAccess || !row.prospectId) {
        return { ...row, prospect: presentedProspect };
      }
      const outreach = deriveOutreach({
        claimed:
          Boolean(row.creatorProfileId) ||
          prospect?.status === ProspectStatus.CLAIMED,
        hasEmail: hasContactEmail(prospect),
        events: outreachEvents.get(row.id),
      });
      return {
        ...row,
        prospect: presentedProspect,
        outreach: {
          state: outreach.state,
          reason: outreach.reason,
          contactedAt: outreach.contactedAt,
        },
      };
    });
    // Brand view: the duplicate/replacement links, so both briefs can point at each other.
    const links = brandAccess
      ? await this.prisma.brief.findUniqueOrThrow({
          where: { id: briefId },
          select: {
            duplicatedFrom: { select: BRIEF_LINK_SELECT },
            replacedBy: { select: BRIEF_LINK_SELECT },
            duplicates: {
              select: BRIEF_LINK_SELECT,
              orderBy: { createdAt: 'desc' },
            },
          },
        })
      : null;
    // Brand view only: what each hire costs the brand. Never computed for creators.
    const brandPricing = brandAccess ? await this.brandPricing(brief) : null;
    return {
      ...this.presentBrief(brief),
      ...(links ?? {}),
      ...(brandPricing ? { commissionRateBps: brandPricing.rateBps } : {}),
      brand: brief.brand,
      invitations,
      applications: brief.applications.map((application) => ({
        ...application,
        proposedRate: asNumber(application.proposedRate),
        offers: application.offers.map((offer) => ({
          ...offer,
          amount: Number(offer.amount),
        })),
        ...(brandPricing
          ? { brandPayment: brandPricing.payments.get(application.id) ?? null }
          : {}),
      })),
    };
  }

  /**
   * Brand-facing cost of each hire on this brief, from the backend's commission calculation:
   * accepted creators show what their obligation actually reserved (snapshotted rate);
   * decidable applications show what Accept would reserve now, using the same compensation
   * rule as accept (acceptCompensation) and the rate currently in force.
   */
  private async brandPricing(brief: {
    id: string;
    brandId: string;
    rateAmount: Prisma.Decimal | null;
    applications: Array<{
      id: string;
      status: ApplicationStatus;
      creatorProfileId: string;
      currency: string;
      proposedRate: Prisma.Decimal | null;
      offers: Array<{
        status: string;
        amount: Prisma.Decimal;
        createdAt: Date;
      }>;
    }>;
  }) {
    const [rateBps, obligations] = await Promise.all([
      applicableCommissionBps(this.prisma, brief.brandId),
      this.prisma.paymentObligation.findMany({
        where: { participant: { campaign: { briefId: brief.id } } },
        include: { participant: { select: { creatorProfileId: true } } },
      }),
    ]);
    const reservedByCreator = new Map(
      obligations.map((row) => [row.participant.creatorProfileId, row]),
    );
    const payments = new Map<
      string,
      BrandPaymentBreakdown | ApplicationQuote | null
    >();
    for (const application of brief.applications) {
      const reserved =
        application.status === ApplicationStatus.ACCEPTED
          ? reservedByCreator.get(application.creatorProfileId)
          : undefined;
      if (reserved) {
        payments.set(application.id, reservedBreakdown(reserved));
        continue;
      }
      if (
        application.status !== ApplicationStatus.APPLIED &&
        application.status !== ApplicationStatus.SHORTLISTED
      ) {
        payments.set(application.id, null);
        continue;
      }
      payments.set(
        application.id,
        quoteApplication(application, brief.rateAmount, rateBps),
      );
    }
    return { rateBps, payments };
  }

  async listJobs(creatorProfileId: string, tab?: string) {
    const applied = await this.prisma.application.findMany({
      where: { creatorProfileId },
      select: { briefId: true },
    });
    const appliedIds = applied.map((row) => row.briefId);

    if (tab === 'applied') {
      const briefs = await this.prisma.brief.findMany({
        where: { id: { in: appliedIds } },
        include: {
          brand: { select: { id: true, name: true } },
          applications: { where: { creatorProfileId } },
        },
        orderBy: { publishedAt: 'desc' },
      });
      return briefs.map((brief) => this.presentJob(brief, creatorProfileId));
    }

    if (tab === 'invited') {
      const briefs = await this.prisma.brief.findMany({
        where: {
          invitations: { some: { creatorProfileId } },
          // Paused (replaced) briefs stay listed for people already invited.
          status: {
            in: [BriefStatus.OPEN, BriefStatus.SELECTING, BriefStatus.PAUSED],
          },
        },
        include: {
          brand: { select: { id: true, name: true } },
          invitations: { where: { creatorProfileId } },
        },
        orderBy: { publishedAt: 'desc' },
      });
      return briefs.map((brief) => this.presentJob(brief, creatorProfileId));
    }

    const creator = await this.prisma.creatorProfile.findUnique({
      where: { id: creatorProfileId },
      include: {
        socialAccounts: {
          include: { snapshots: { orderBy: { capturedAt: 'desc' }, take: 1 } },
        },
      },
    });
    const matchProfile = {
      categories: creator?.categories ?? [],
      languages: creator?.languages ?? [],
      locationCountry: creator?.locationCountry,
      locationCity: creator?.locationCity,
      channels: [
        ...new Set(
          (creator?.socialAccounts ?? []).map((account) => account.channel),
        ),
      ],
      followers: Math.max(
        0,
        ...(creator?.socialAccounts ?? []).map(
          (account) => account.snapshots[0]?.followers ?? 0,
        ),
      ),
      typicalRateMin: creator?.typicalRateMin
        ? Number(creator.typicalRateMin)
        : null,
      typicalRateMax: creator?.typicalRateMax
        ? Number(creator.typicalRateMax)
        : null,
    };

    const open = await this.prisma.brief.findMany({
      where: {
        status: { in: [BriefStatus.OPEN, BriefStatus.SELECTING] },
        distribution: {
          in: [BriefDistribution.OPEN, BriefDistribution.HYBRID],
        },
      },
      include: {
        brand: { select: { id: true, name: true } },
        applications: { where: { creatorProfileId } },
      },
      take: 80,
    });

    return open
      .map((brief) => ({
        brief,
        score: scoreBriefFit(
          {
            channels: brief.channels,
            category: brief.category,
            rateAmount: brief.rateAmount ? Number(brief.rateAmount) : null,
            rateMin: brief.rateMin ? Number(brief.rateMin) : null,
            rateMax: brief.rateMax ? Number(brief.rateMax) : null,
            publishedAt: brief.publishedAt,
            eligibility: brief.eligibility,
          },
          matchProfile,
        ),
      }))
      .sort(
        (a, b) =>
          b.score - a.score ||
          (b.brief.publishedAt?.getTime() ?? 0) -
            (a.brief.publishedAt?.getTime() ?? 0),
      )
      .slice(0, 50)
      .map((item) => ({
        ...this.presentJob(item.brief, creatorProfileId),
        matchScore: item.score,
      }));
  }

  async invite(
    userId: string,
    briefId: string,
    input: { creatorProfileId?: string; prospectId?: string; message?: string },
  ): Promise<BriefInvitation & { delivery: InviteDelivery }> {
    const creatorProfileId = input.creatorProfileId?.trim();
    const prospectId = input.prospectId?.trim();
    if (!creatorProfileId && !prospectId) {
      throw new BadRequestException(
        'Select a claimed creator or an unclaimed account.',
      );
    }
    if (creatorProfileId && prospectId) {
      throw new BadRequestException(
        'Invite either a claimed creator or an unclaimed account.',
      );
    }

    const brief = await this.prisma.brief.findUnique({
      where: { id: briefId },
      include: { brand: true },
    });
    if (!brief) throw new NotFoundException('Brief not found.');
    await this.workspace.requireBrandPermission(
      userId,
      brief.brandId,
      'briefs.manage',
    );
    if (brief.status === BriefStatus.PAUSED) {
      throw new BadRequestException(
        'This brief was replaced and no longer takes invitations. Invite creators to the replacement.',
      );
    }

    if (creatorProfileId) {
      const creator = await this.prisma.creatorProfile.findUnique({
        where: { id: creatorProfileId },
      });
      if (!creator) throw new NotFoundException('Creator not found.');
      const invite = await this.prisma.briefInvitation.upsert({
        where: {
          briefId_creatorProfileId: { briefId, creatorProfileId },
        },
        create: {
          briefId,
          creatorProfileId,
          message: input.message,
          status: 'SENT',
        },
        update: { message: input.message, status: 'SENT' },
      });
      await this.notifyInvitee(creator.userId, invite.id, brief, input.message);
      await this.audit(userId, 'brief.invite', 'BriefInvitation', invite.id);
      return { ...invite, delivery: { channel: 'IN_APP', status: 'sent' } };
    }

    const prospect = await this.prisma.creatorProspect.findUnique({
      where: { id: prospectId },
    });
    if (!prospect) throw new NotFoundException('Unclaimed account not found.');
    if (
      prospect.status === ProspectStatus.CLAIMED &&
      prospect.claimedProfileId
    ) {
      return this.invite(userId, briefId, {
        creatorProfileId: prospect.claimedProfileId,
        message: input.message,
      });
    }

    const existing = await this.prisma.briefInvitation.findFirst({
      where: { briefId, prospectId },
    });
    const invite = existing
      ? await this.prisma.briefInvitation.update({
          where: { id: existing.id },
          data: { message: input.message, status: 'SENT' },
        })
      : await this.prisma.briefInvitation.create({
          data: {
            briefId,
            prospectId,
            message: input.message,
            status: 'SENT',
          },
        });

    const openInterest = await this.prisma.brandInterest.findFirst({
      where: {
        brandId: brief.brandId,
        prospectId,
        status: { not: 'CLOSED' },
      },
      orderBy: { createdAt: 'desc' },
    });
    // Keep a link that still works and can be rebuilt, so a re-invite never breaks a
    // link Woosh already emailed or an admin already sent. Expired links, and older
    // random links that cannot be rebuilt, get a new one as before.
    const reusable =
      openInterest && openInterest.claimTokenExpiresAt > new Date()
        ? recoverClaimToken(openInterest)
        : null;
    const issued = reusable
      ? null
      : issueClaimToken(brief.brandId, prospectId!);
    const raw = reusable ?? issued!.raw;
    if (openInterest) {
      await this.prisma.brandInterest.update({
        where: { id: openInterest.id },
        data: {
          message: input.message,
          status: 'INVITED',
          ...(issued
            ? { claimToken: issued.hash, claimTokenExpiresAt: issued.expiresAt }
            : {}),
        },
      });
    } else {
      await this.prisma.brandInterest.create({
        data: {
          brandId: brief.brandId,
          prospectId,
          message: input.message,
          status: 'INVITED',
          claimToken: issued!.hash,
          claimTokenExpiresAt: issued!.expiresAt,
          createdById: userId,
        },
      });
    }
    if (prospect.status === ProspectStatus.UNCLAIMED) {
      await this.prisma.creatorProspect.update({
        where: { id: prospect.id },
        data: { status: ProspectStatus.CLAIM_PENDING },
      });
    }

    await this.audit(userId, 'brief.invite', 'BriefInvitation', invite.id);

    const claimEmail = prospect.contactEmail?.trim().toLowerCase();
    if (!claimEmail) {
      // No email to send to. Woosh admin contacts the creator from the ops outreach queue.
      return {
        ...invite,
        delivery: { channel: 'ADMIN_OUTREACH', status: 'pending' },
      };
    }

    const href = this.mail.frontendUrl(`/claim/${raw}`);
    const sent = await this.mail.sendBestEffort({
      ...claimInviteMessage({
        brandName: brief.brand.name,
        handle: prospect.handle,
        href,
        note: input.message,
        briefTitle: brief.title,
        briefSummary: this.briefInviteCopy(brief, input.message),
      }),
      to: claimEmail,
    });
    // Only Resend accepting the request counts as sent; the console stub does not.
    const result: EmailResult =
      sent.provider === 'resend'
        ? 'sent'
        : sent.provider === 'console'
          ? 'not_configured'
          : 'failed';
    await this.audit(userId, EMAIL_AUDIT_ACTION, 'BriefInvitation', invite.id, {
      result,
      ...(sent.provider === 'resend' ? { providerId: sent.id } : {}),
    });
    return { ...invite, delivery: { channel: 'EMAIL', status: result } };
  }

  /**
   * First invite: the original `brief-invited:<invitationId>` notification and email.
   * Re-invite (that notification already exists): a new reminder notification, emailed
   * through the same policy, preferences and template. Its dedupe key is bucketed by
   * REINVITE_REMINDER_WINDOW_MS, and any invite or reminder notified inside the window
   * suppresses it, so repeated processing of one invite action emails once.
   */
  private async notifyInvitee(
    userId: string,
    invitationId: string,
    brief: {
      id: string;
      brand: { name: string };
      title: string;
      description: string;
    },
    message?: string,
  ) {
    const firstKey = `brief-invited:${invitationId}`;
    const reminderPrefix = `${firstKey}:reminder:`;
    const notification = {
      userId,
      type: 'brief.invited',
      title: `${brief.brand.name} invited you to ${brief.title}`,
      body: this.briefInviteCopy(brief, message),
      href: `/app/jobs/${brief.id}`,
    };
    const alreadyNotified = await this.prisma.notification.findUnique({
      where: { dedupeKey: firstKey },
      select: { id: true },
    });
    if (!alreadyNotified) {
      await this.notifications.create({ ...notification, dedupeKey: firstKey });
      return;
    }

    const now = Date.now();
    const recent = await this.prisma.notification.findFirst({
      where: {
        userId,
        createdAt: { gte: new Date(now - REINVITE_REMINDER_WINDOW_MS) },
        OR: [
          { dedupeKey: firstKey },
          { dedupeKey: { startsWith: reminderPrefix } },
        ],
      },
      select: { id: true },
    });
    if (recent) return;
    await this.notifications.create({
      ...notification,
      title: `Reminder: ${notification.title}`,
      dedupeKey: `${reminderPrefix}${Math.floor(now / REINVITE_REMINDER_WINDOW_MS)}`,
    });
  }

  private briefInviteCopy(
    brief: { brand: { name: string }; title: string; description: string },
    message?: string,
  ) {
    const summary = brief.description.replace(/\s+/g, ' ').trim().slice(0, 220);
    return [
      `${brief.brand.name} invited you to “${brief.title}”.`,
      summary
        ? `${summary}${brief.description.trim().length > 220 ? '…' : ''}`
        : '',
      message?.trim() || '',
    ]
      .filter(Boolean)
      .join(' ');
  }

  async markInvitationViewed(creatorProfileId: string, briefId: string) {
    const invite = await this.prisma.briefInvitation.findUnique({
      where: { briefId_creatorProfileId: { briefId, creatorProfileId } },
    });
    if (!invite || invite.viewedAt) return invite;
    if (invite.status !== 'SENT' && invite.status !== 'VIEWED') return invite;
    return this.prisma.briefInvitation.update({
      where: { id: invite.id },
      data: { status: 'VIEWED', viewedAt: new Date() },
    });
  }

  async declineInvitation(
    creatorProfileId: string,
    invitationId: string,
    reason?: string,
  ) {
    const invite = await this.prisma.briefInvitation.findUnique({
      where: { id: invitationId },
    });
    if (!invite || invite.creatorProfileId !== creatorProfileId) {
      throw new NotFoundException('Invitation not found.');
    }
    if (invite.status !== 'SENT' && invite.status !== 'VIEWED') {
      throw new BadRequestException(
        'This invitation can no longer be declined.',
      );
    }
    const declined = await this.prisma.briefInvitation.update({
      where: { id: invite.id },
      data: {
        status: 'DECLINED',
        respondedAt: new Date(),
        responseReason: reason,
      },
    });
    const [brief, creator] = await Promise.all([
      this.prisma.brief.findUniqueOrThrow({ where: { id: declined.briefId } }),
      this.prisma.creatorProfile.findUnique({
        where: { id: creatorProfileId },
      }),
    ]);
    await this.notifications.notifyBrand(brief.brandId, {
      type: 'invitation.declined',
      title: `${creator?.displayName ?? 'A creator'} declined your invitation`,
      body: reason?.trim()
        ? `${brief.title}: “${reason.trim().slice(0, 160)}”`
        : `${brief.title}. You can invite other creators from Discover.`,
      href: `/app/briefs/${declined.briefId}`,
      dedupePrefix: `invitation-declined:${declined.id}`,
    });
    return declined;
  }

  /**
   * Admin review. Approving a replacement also pauses the brief it replaces, in the same
   * serializable transaction: either both happen or neither does. Rejecting never
   * touches the original.
   */
  async moderate(
    adminId: string,
    briefId: string,
    approve: boolean,
    reason?: string,
  ) {
    await this.workspace.requirePlatformAdmin(adminId);
    const brief = await this.prisma.brief.findUnique({
      where: { id: briefId },
    });
    if (!brief) throw new NotFoundException('Brief not found.');
    if (brief.status !== BriefStatus.PENDING_MODERATION) {
      throw new BadRequestException('Brief is not awaiting moderation.');
    }

    let result: {
      updated: NonNullable<typeof brief>;
      pausedOriginal: { id: string; title: string } | null;
    };
    try {
      result = await this.prisma.$transaction(
        async (tx) => {
          if (approve && brief.duplicatedFromId) {
            // Re-read inside the transaction: the deadline may have passed during review.
            // Approving would open the replacement, pause the original, and then the
            // expiry job would close the replacement, leaving nothing live.
            const current = await tx.brief.findUniqueOrThrow({
              where: { id: briefId },
              select: { applicationDeadline: true },
            });
            if (
              current.applicationDeadline &&
              current.applicationDeadline <= new Date()
            ) {
              throw new BadRequestException(
                'This replacement’s application deadline has passed, so it cannot be approved. The deadline must be updated first: reject it so the brand can duplicate it, set a new deadline and resubmit. The original brief stays open.',
              );
            }
          }
          // Only one decision wins; a concurrent review matches nothing and rolls back.
          const decided = await tx.brief.updateMany({
            where: { id: briefId, status: BriefStatus.PENDING_MODERATION },
            data: approve
              ? { status: BriefStatus.OPEN, publishedAt: new Date() }
              : { status: BriefStatus.CANCELLED },
          });
          if (decided.count !== 1) {
            throw new ConflictException(
              'This brief has already been reviewed.',
            );
          }
          const pausedOriginal =
            approve && brief.duplicatedFromId
              ? await this.pauseReplacedOriginal(tx, {
                  id: brief.id,
                  brandId: brief.brandId,
                  duplicatedFromId: brief.duplicatedFromId,
                  actorId: adminId,
                })
              : null;
          await tx.auditEvent.create({
            data: {
              actorId: adminId,
              action: approve
                ? 'brief.moderate.approve'
                : 'brief.moderate.reject',
              targetType: 'Brief',
              targetId: briefId,
              after: {
                reason: reason ?? null,
                ...(brief.duplicatedFromId
                  ? {
                      replacementFor: brief.duplicatedFromId,
                      pausedOriginalId: pausedOriginal?.id ?? null,
                    }
                  : {}),
              },
            },
          });
          return {
            updated: await tx.brief.findUniqueOrThrow({
              where: { id: briefId },
            }),
            pausedOriginal,
          };
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      );
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        (error.code === 'P2034' || error.code === 'P2002')
      ) {
        // Lost a race (another review, or the original changed); nothing was applied.
        throw new ConflictException(
          'This brief changed at the same time. Reload and try again.',
        );
      }
      throw error;
    }

    const { updated, pausedOriginal } = result;
    // After commit: a notification never undoes or blocks the decision.
    await this.notifications.notifyBrand(updated.brandId, {
      type: approve ? 'brief.approved' : 'brief.rejected',
      title: approve
        ? `${updated.title} is live`
        : `${updated.title} was not approved`,
      body: approve
        ? pausedOriginal
          ? `Your replacement brief passed review and is open for applications. “${pausedOriginal.title}” is now paused: it takes no new applications, and existing applicants, offers and campaigns carry on.`
          : 'Your brief passed review and is open for applications.'
        : reason?.trim() ||
          'Your brief did not pass review. Contact support for details.',
      href: `/app/briefs/${updated.id}`,
      dedupePrefix: `brief-moderated:${updated.id}`,
    });
    return this.presentBrief(updated);
  }

  /**
   * Pause the original of an approved replacement, inside the approval transaction.
   * Only the same brand's live original that has not been replaced already is paused;
   * otherwise (closed, already replaced, broken link) nothing changes.
   */
  private async pauseReplacedOriginal(
    tx: Prisma.TransactionClient,
    replacement: {
      id: string;
      brandId: string;
      duplicatedFromId: string;
      actorId: string;
    },
  ) {
    const original = await tx.brief.findUnique({
      where: { id: replacement.duplicatedFromId },
      select: { id: true, brandId: true, status: true, title: true },
    });
    if (!original || original.brandId !== replacement.brandId) return null;
    const paused = await tx.brief.updateMany({
      where: {
        id: original.id,
        brandId: replacement.brandId,
        status: { in: LIVE_STATUSES },
        replacedById: null,
      },
      data: { status: BriefStatus.PAUSED, replacedById: replacement.id },
    });
    if (paused.count !== 1) return null;
    await tx.auditEvent.create({
      data: {
        actorId: replacement.actorId,
        action: 'brief.retire',
        targetType: 'Brief',
        targetId: original.id,
        before: { status: original.status },
        after: {
          status: BriefStatus.PAUSED,
          replacementBriefId: replacement.id,
          trigger: 'replacement_approved',
        },
      },
    });
    return { id: original.id, title: original.title };
  }

  async closeBrief(userId: string, briefId: string) {
    const brief = await this.prisma.brief.findUnique({
      where: { id: briefId },
    });

    if (!brief) throw new NotFoundException('Brief not found.');

    await this.workspace.requireBrandPermission(
      userId,
      brief.brandId,
      'briefs.manage',
    );

    // Live briefs, and paused (replaced) originals, can be closed for good.
    const closable: BriefStatus[] = [...LIVE_STATUSES, BriefStatus.PAUSED];
    if (!closable.includes(brief.status)) {
      throw new BadRequestException(
        'This brief cannot be closed from its current status.',
      );
    }

    const closed = await this.prisma.brief.updateMany({
      where: { id: briefId, status: { in: closable } },
      data: { status: BriefStatus.CLOSED },
    });
    if (closed.count !== 1) {
      throw new ConflictException(
        'This brief changed at the same time. Reload and try again.',
      );
    }
    const updated = await this.prisma.brief.findUniqueOrThrow({
      where: { id: briefId },
    });

    await this.audit(userId, 'brief.close', 'Brief', briefId);

    return this.presentBrief(updated);
  }

  presentBrief(brief: {
    id: string;
    brandId: string;
    title: string;
    description: string;
    objective: string | null;
    category: string | null;
    status: BriefStatus;
    distribution: BriefDistribution;
    rateMode: RateMode;
    rateAmount: unknown;
    rateMin: unknown;
    rateMax: unknown;
    currency: string;
    channels: SocialChannel[];
    deliverables: unknown;
    applicationDeadline: Date | null;
    maxCreators: number | null;
    eligibility: unknown;
    rights: unknown;
    timing: unknown;
    duplicatedFromId: string | null;
    replacedById: string | null;
    publishedAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
  }) {
    return {
      id: brief.id,
      brandId: brief.brandId,
      title: brief.title,
      description: brief.description,
      objective: brief.objective,
      category: brief.category,
      status: brief.status,
      distribution: brief.distribution,
      rateMode: brief.rateMode,
      rateAmount: asNumber(brief.rateAmount as never),
      rateMin: asNumber(brief.rateMin as never),
      rateMax: asNumber(brief.rateMax as never),
      currency: brief.currency,
      channels: brief.channels,
      deliverables: brief.deliverables,
      applicationDeadline: brief.applicationDeadline,
      maxCreators: brief.maxCreators,
      eligibility: brief.eligibility,
      // Usage rights and timing the brand entered; creators need them to decide.
      rights: brief.rights,
      timing: brief.timing,
      duplicatedFromId: brief.duplicatedFromId,
      replacedById: brief.replacedById,
      publishedAt: brief.publishedAt,
      createdAt: brief.createdAt,
      updatedAt: brief.updatedAt,
    };
  }

  private presentJob(
    brief: {
      id: string;
      brandId: string;
      title: string;
      description: string;
      objective: string | null;
      category: string | null;
      status: BriefStatus;
      distribution: BriefDistribution;
      rateMode: RateMode;
      rateAmount: unknown;
      rateMin: unknown;
      rateMax: unknown;
      currency: string;
      channels: SocialChannel[];
      deliverables: unknown;
      applicationDeadline: Date | null;
      maxCreators: number | null;
      eligibility: unknown;
      rights: unknown;
      timing: unknown;
      duplicatedFromId: string | null;
      replacedById: string | null;
      publishedAt: Date | null;
      createdAt: Date;
      updatedAt: Date;
      brand: { id: string; name: string };
      applications?: Array<{ id: string; status: string }>;
      invitations?: Array<{ id: string; status: string }>;
    },
    _creatorProfileId: string,
  ) {
    return {
      ...this.presentBrief(brief),
      brand: brief.brand,
      myApplication: brief.applications?.[0] ?? null,
      myInvitation: brief.invitations?.[0] ?? null,
    };
  }

  private assertRates(input: CreateBriefDto) {
    const rateMode = input.rateMode ?? 'FIXED_NON_NEGOTIABLE';
    if (rateMode === 'RANGE_NEGOTIABLE') {
      if (input.rateMin == null || input.rateMax == null) {
        throw new BadRequestException(
          'Negotiable ranges require a minimum and maximum rate.',
        );
      }
      if (input.rateMin > input.rateMax) {
        throw new BadRequestException(
          'Minimum rate cannot exceed maximum rate.',
        );
      }
      return;
    }
    if (input.rateAmount == null || input.rateAmount <= 0) {
      throw new BadRequestException(
        'This rate mode requires a positive amount.',
      );
    }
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
