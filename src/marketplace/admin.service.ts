import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { BriefStatus, ProspectStatus } from '@prisma/client';
import { issueClaimToken, recoverClaimToken } from '../creator/claim-link';
import { SupplyService } from '../creator/supply.service';
import { MailService } from '../mail/mail.service';
import { WorkspaceService } from '../organisation/workspace.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  OUTREACH_AUDIT_ACTION,
  deriveOutreach,
  hasContactEmail,
  loadOutreachEvents,
  type OutreachChannel,
} from './outreach';
import type { CreateProspectDto } from '../creator/dto/create-prospect.dto';

@Injectable()
export class AdminOpsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly workspace: WorkspaceService,
    private readonly supply: SupplyService,
    private readonly mail: MailService,
  ) {}

  async listPendingBriefs(adminId: string) {
    await this.workspace.requirePlatformAdmin(adminId);
    const rows = await this.prisma.brief.findMany({
      where: { status: BriefStatus.PENDING_MODERATION },
      include: {
        brand: {
          select: {
            name: true,
            organisation: { select: { publicName: true } },
          },
        },
        // Replacements always come here; reviewers compare with the original.
        duplicatedFrom: { select: { id: true, title: true, status: true } },
      },
      orderBy: { createdAt: 'asc' },
      take: 100,
    });
    return rows.map((brief) => ({
      id: brief.id,
      title: brief.title,
      status: brief.status,
      brand: brief.brand,
      replacementFor: brief.duplicatedFrom,
    }));
  }

  async listOrganisations(adminId: string) {
    await this.workspace.requirePlatformAdmin(adminId);
    return this.prisma.organisation.findMany({
      select: {
        id: true,
        publicName: true,
        type: true,
        verifiedAt: true,
        brands: { select: { id: true, name: true }, orderBy: { name: 'asc' } },
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
  }

  async listUsers(adminId: string) {
    await this.workspace.requirePlatformAdmin(adminId);
    return this.prisma.user.findMany({
      select: {
        id: true,
        name: true,
        email: true,
        isPlatformAdmin: true,
        creatorProfile: { select: { displayName: true } },
        memberships: {
          select: { organisation: { select: { type: true } } },
          take: 1,
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
  }

  async prospectCount(adminId: string) {
    await this.workspace.requirePlatformAdmin(adminId);
    const count = await this.prisma.creatorProspect.count();
    return { count };
  }

  async listBriefInvites(adminId: string) {
    await this.workspace.requirePlatformAdmin(adminId);
    const rows = await this.prisma.briefInvitation.findMany({
      include: {
        brief: {
          select: {
            id: true,
            title: true,
            status: true,
            distribution: true,
            brand: {
              select: {
                id: true,
                name: true,
                organisation: { select: { publicName: true, type: true } },
              },
            },
          },
        },
        creator: {
          select: {
            id: true,
            displayName: true,
            socialAccounts: {
              select: { channel: true, handle: true },
              take: 4,
            },
          },
        },
        prospect: {
          select: {
            id: true,
            handle: true,
            displayName: true,
            channel: true,
            status: true,
            contactEmail: true,
            contactPhone: true,
            website: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });

    const prospectRows = rows.filter((row) => row.prospectId);
    const events = await loadOutreachEvents(
      this.prisma,
      prospectRows.map((row) => row.id),
    );
    const interests = await this.loadClaimInterests(
      prospectRows.map((row) => ({
        brandId: row.brief.brand.id,
        prospectId: row.prospectId!,
      })),
    );

    return rows
      .map((row) => {
        const claimed =
          Boolean(row.creatorProfileId && row.creator) ||
          row.prospect?.status === ProspectStatus.CLAIMED;
        const handle =
          row.prospect?.handle ||
          row.creator?.socialAccounts.find((account) => account.handle)
            ?.handle ||
          null;
        const channel =
          row.prospect?.channel ||
          row.creator?.socialAccounts.find((account) => account.channel)
            ?.channel ||
          null;
        const contactEmail = row.prospect?.contactEmail?.trim() || null;
        const contactPhone = row.prospect?.contactPhone?.trim() || null;
        const outreach = row.prospectId
          ? deriveOutreach({
              claimed,
              hasEmail: Boolean(contactEmail),
              events: events.get(row.id),
            })
          : null;
        const claimLink = row.prospectId
          ? this.presentClaimLink({
              claimed,
              hasEmail: Boolean(contactEmail),
              interest:
                interests.get(`${row.brief.brand.id}:${row.prospectId}`) ??
                null,
            })
          : null;
        return {
          id: row.id,
          status: row.status,
          message: row.message,
          createdAt: row.createdAt,
          viewedAt: row.viewedAt,
          claimed,
          needsManualOutreach: outreach?.state === 'AWAITING_OUTREACH',
          outreach,
          claimLink,
          brief: {
            id: row.brief.id,
            title: row.brief.title,
            status: row.brief.status,
            distribution: row.brief.distribution,
          },
          brand: row.brief.brand,
          creator: row.creator
            ? { id: row.creator.id, displayName: row.creator.displayName }
            : null,
          prospect: row.prospect
            ? {
                id: row.prospect.id,
                handle: row.prospect.handle,
                displayName: row.prospect.displayName,
                status: row.prospect.status,
              }
            : null,
          contactEmail,
          contactPhone,
          profileUrl: socialProfileUrl(channel, handle),
          handle,
        };
      })
      .sort(
        (a, b) =>
          outreachRank(a.outreach?.state) - outreachRank(b.outreach?.state),
      );
  }

  /**
   * Record that an admin manually contacted an unclaimed creator (or undo it). Woosh
   * never messages the creator here; this only stores the admin's confirmation.
   */
  async updateInviteOutreach(
    adminId: string,
    invitationId: string,
    input: { contacted: boolean; channel?: OutreachChannel; note?: string },
  ) {
    await this.workspace.requirePlatformAdmin(adminId);
    const invitation = await this.prisma.briefInvitation.findUnique({
      where: { id: invitationId },
      include: { prospect: { select: { status: true, contactEmail: true } } },
    });
    if (!invitation) throw new NotFoundException('Invitation not found.');
    if (!invitation.prospectId || !invitation.prospect) {
      throw new BadRequestException(
        'Only invitations to unclaimed creators need outreach.',
      );
    }
    const claimed =
      Boolean(invitation.creatorProfileId) ||
      invitation.prospect.status === ProspectStatus.CLAIMED;
    if (claimed) {
      throw new BadRequestException(
        'This creator has already claimed their profile.',
      );
    }
    if (input.contacted && !input.channel) {
      throw new BadRequestException('Choose how you contacted the creator.');
    }
    const note = input.note?.trim() || null;
    await this.prisma.auditEvent.create({
      data: {
        actorId: adminId,
        action: OUTREACH_AUDIT_ACTION,
        targetType: 'BriefInvitation',
        targetId: invitation.id,
        after: input.contacted
          ? { state: 'CONTACTED', channel: input.channel!, note }
          : { state: 'AWAITING_OUTREACH' },
      },
    });
    const events = await loadOutreachEvents(this.prisma, [invitation.id]);
    return deriveOutreach({
      claimed,
      hasEmail: hasContactEmail(invitation.prospect),
      events: events.get(invitation.id),
    });
  }

  /**
   * Issue a claim link an admin can share, for an invite whose link has expired or was
   * created before links could be shown again (and so was never sent to an email-less
   * creator). A link that still works is never replaced.
   */
  async renewInviteClaimLink(adminId: string, invitationId: string) {
    await this.workspace.requirePlatformAdmin(adminId);
    const invitation = await this.prisma.briefInvitation.findUnique({
      where: { id: invitationId },
      include: {
        brief: { select: { brandId: true } },
        prospect: { select: { status: true, contactEmail: true } },
      },
    });
    if (!invitation) throw new NotFoundException('Invitation not found.');
    if (!invitation.prospectId || !invitation.prospect) {
      throw new BadRequestException(
        'Only invitations to unclaimed creators have claim links.',
      );
    }
    const claimed =
      Boolean(invitation.creatorProfileId) ||
      invitation.prospect.status === ProspectStatus.CLAIMED;
    const interest = (
      await this.loadClaimInterests([
        {
          brandId: invitation.brief.brandId,
          prospectId: invitation.prospectId,
        },
      ])
    ).get(`${invitation.brief.brandId}:${invitation.prospectId}`);
    const current = this.presentClaimLink({
      claimed,
      hasEmail: hasContactEmail(invitation.prospect),
      interest: interest ?? null,
    });
    if (!interest || !current.canRenew) {
      throw new BadRequestException(
        current.state === 'READY'
          ? 'This claim link still works. Copy it instead.'
          : current.state === 'CLAIMED'
            ? 'This creator has already claimed their profile.'
            : 'This claim link cannot be renewed here.',
      );
    }
    const issued = issueClaimToken(
      invitation.brief.brandId,
      invitation.prospectId,
    );
    await this.prisma.brandInterest.update({
      where: { id: interest.id },
      data: {
        claimToken: issued.hash,
        claimTokenExpiresAt: issued.expiresAt,
        status: 'INVITED',
      },
    });
    await this.prisma.auditEvent.create({
      data: {
        actorId: adminId,
        action: 'brief.invite.claim_link_renewed',
        targetType: 'BriefInvitation',
        targetId: invitation.id,
        after: {
          brandInterestId: interest.id,
          expiresAt: issued.expiresAt.toISOString(),
        },
      },
    });
    return {
      state: 'READY' as const,
      url: this.mail.frontendUrl(`/claim/${issued.raw}`),
      expiresAt: issued.expiresAt,
      canRenew: false,
    };
  }

  /** Latest non-closed claim record per brand + prospect. */
  private async loadClaimInterests(
    pairs: Array<{ brandId: string; prospectId: string }>,
  ) {
    const byKey = new Map<
      string,
      {
        id: string;
        brandId: string;
        prospectId: string | null;
        claimToken: string;
        claimTokenExpiresAt: Date;
        status: string;
      }
    >();
    if (!pairs.length) return byKey;
    const rows = await this.prisma.brandInterest.findMany({
      where: {
        status: { not: 'CLOSED' },
        OR: pairs.map((pair) => ({
          brandId: pair.brandId,
          prospectId: pair.prospectId,
        })),
      },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        brandId: true,
        prospectId: true,
        claimToken: true,
        claimTokenExpiresAt: true,
        status: true,
      },
    });
    for (const row of rows) {
      const key = `${row.brandId}:${row.prospectId}`;
      if (!byKey.has(key)) byKey.set(key, row);
    }
    return byKey;
  }

  private presentClaimLink(input: {
    claimed: boolean;
    hasEmail: boolean;
    interest: {
      brandId: string;
      prospectId: string | null;
      claimToken: string;
      claimTokenExpiresAt: Date;
      status: string;
    } | null;
  }): {
    state: 'READY' | 'EXPIRED' | 'UNAVAILABLE' | 'CLAIMED' | 'MISSING';
    url: string | null;
    expiresAt: Date | null;
    canRenew: boolean;
  } {
    const { interest } = input;
    if (input.claimed || interest?.status === 'CLAIMED') {
      return { state: 'CLAIMED', url: null, expiresAt: null, canRenew: false };
    }
    if (!interest)
      return { state: 'MISSING', url: null, expiresAt: null, canRenew: false };
    const expiresAt = interest.claimTokenExpiresAt;
    if (expiresAt <= new Date()) {
      return { state: 'EXPIRED', url: null, expiresAt, canRenew: true };
    }
    const raw = recoverClaimToken(interest);
    if (!raw) {
      // Older random link. For an email-less creator it was never sent anywhere, so a
      // replacement is safe; for an email creator it may be sitting in their inbox.
      return {
        state: 'UNAVAILABLE',
        url: null,
        expiresAt,
        canRenew: !input.hasEmail,
      };
    }
    return {
      state: 'READY',
      url: this.mail.frontendUrl(`/claim/${raw}`),
      expiresAt,
      canRenew: false,
    };
  }

  async verifyOrganisation(
    adminId: string,
    organisationId: string,
    verified: boolean,
  ) {
    await this.workspace.requirePlatformAdmin(adminId);
    const organisation = await this.prisma.organisation.findUnique({
      where: { id: organisationId },
      select: { id: true, verifiedAt: true },
    });
    if (!organisation) throw new NotFoundException('Organisation not found.');
    const updated = await this.prisma.organisation.update({
      where: { id: organisationId },
      data: { verifiedAt: verified ? new Date() : null },
      select: {
        id: true,
        publicName: true,
        type: true,
        verifiedAt: true,
      },
    });
    await this.prisma.auditEvent.create({
      data: {
        actorId: adminId,
        action: verified ? 'organisation.verify' : 'organisation.unverify',
        targetType: 'Organisation',
        targetId: organisationId,
        before: { verifiedAt: organisation.verifiedAt },
        after: { verifiedAt: updated.verifiedAt },
      },
    });
    return updated;
  }

  async setUserAdmin(adminId: string, userId: string, isAdmin: boolean) {
    await this.workspace.requirePlatformAdmin(adminId);
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, isPlatformAdmin: true },
    });
    if (!user) throw new NotFoundException('User not found.');
    if (!isAdmin) {
      const remaining = await this.prisma.user.count({
        where: { isPlatformAdmin: true, NOT: { id: userId } },
      });
      if (remaining === 0) {
        throw new BadRequestException('Cannot revoke the last platform admin.');
      }
    }
    const updated = await this.prisma.user.update({
      where: { id: userId },
      data: { isPlatformAdmin: isAdmin },
      select: { id: true, email: true, isPlatformAdmin: true },
    });
    await this.prisma.auditEvent.create({
      data: {
        actorId: adminId,
        action: isAdmin ? 'user.admin.grant' : 'user.admin.revoke',
        targetType: 'User',
        targetId: userId,
        after: { isPlatformAdmin: isAdmin },
      },
    });
    return updated;
  }

  async seedProspects(adminId: string, rows: CreateProspectDto[]) {
    await this.workspace.requirePlatformAdmin(adminId);
    let upserted = 0;
    let skipped = 0;
    for (const row of rows) {
      if (!row.handle?.trim()) {
        skipped += 1;
        continue;
      }
      await this.supply.createProspect(adminId, {
        ...row,
        locationCountry: row.locationCountry || 'NG',
      });
      upserted += 1;
    }
    return { upserted, skipped };
  }
}

const OUTREACH_ORDER = [
  'AWAITING_OUTREACH',
  'CONTACTED',
  'EMAIL_UNCONFIRMED',
  'EMAIL_SENT',
  'CLAIMED',
];

/** Outreach still to do first, then contacted, then everything else (claimed invites last). */
function outreachRank(state: string | undefined) {
  const index = state ? OUTREACH_ORDER.indexOf(state) : -1;
  return index === -1 ? OUTREACH_ORDER.length : index;
}

function socialProfileUrl(channel: string | null, handle: string | null) {
  const slug = handle?.trim().replace(/^@+/, '');
  if (!slug) return null;
  if (channel === 'TIKTOK') return `https://www.tiktok.com/@${slug}`;
  if (channel === 'YOUTUBE') return `https://www.youtube.com/@${slug}`;
  return `https://www.instagram.com/${slug}/`;
}
