import { PosthogService } from '../posthog/posthog.service';
import {
  BadRequestException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import type { DisputeCategory, DisputeResolutionType } from '@prisma/client';
import { obligationBrandTotal } from '../common/fees';
import {
  canTransitionObligation,
  disputeWindowOpen,
} from '../common/payments-policy';
import { WorkspaceService } from '../organisation/workspace.service';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { reverseCommission } from './commission-ledger';
import { PayoutService } from './payout.service';

function assertTransition(
  from: Parameters<typeof canTransitionObligation>[0],
  to: Parameters<typeof canTransitionObligation>[1],
) {
  if (!canTransitionObligation(from, to)) {
    throw new BadRequestException(`Payment cannot move from ${from} to ${to}.`);
  }
}

@Injectable()
export class DisputesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly workspace: WorkspaceService,
    private readonly payouts: PayoutService,
    private readonly notifications: NotificationsService,
    @Optional() private readonly posthog?: PosthogService,
  ) {}

  async open(input: {
    actorUserId: string;
    obligationId: string;
    category: DisputeCategory;
    subject: string;
    description: string;
    requestedResolution?: string;
  }) {
    const { obligation } = await this.payouts.requireObligationAccess(
      input.obligationId,
      input.actorUserId,
    );
    if (!['APPROVED', 'FAILED'].includes(obligation.status)) {
      throw new BadRequestException('This payment cannot be disputed.');
    }
    if (
      input.category !== 'PAYOUT_DELAY' &&
      !disputeWindowOpen(obligation.availableAt)
    ) {
      throw new BadRequestException('The 72-hour dispute window has closed.');
    }
    const existing = obligation.disputes.find((row) =>
      ['OPEN', 'UNDER_REVIEW'].includes(row.status),
    );
    if (existing) return existing;
    assertTransition(obligation.status, 'DISPUTED');
    const dispute = await this.prisma.$transaction(async (tx) => {
      // Freeze only if the payment is still disputable right now. A payout claimed since we
      // read it (PROCESSING) must never be overwritten, or a refund could pay twice.
      const frozen = await tx.paymentObligation.updateMany({
        where: { id: obligation.id, status: { in: ['APPROVED', 'FAILED'] } },
        data: { status: 'DISPUTED' },
      });
      if (frozen.count !== 1) {
        throw new BadRequestException(
          'This payment changed while opening the dispute (a payout may be in progress). Refresh and try again.',
        );
      }
      const created = await tx.dispute.create({
        data: {
          raisedById: input.actorUserId,
          obligationId: obligation.id,
          campaignId: obligation.participant.campaign.id,
          category: input.category,
          subject: input.subject.trim(),
          description: input.description.trim(),
          requestedResolution: input.requestedResolution?.trim() || undefined,
          responseDueAt: new Date(Date.now() + 2 * 86_400_000),
        },
      });
      return created;
    });
    await this.prisma.auditEvent.create({
      data: {
        actorId: input.actorUserId,
        action: 'payment.dispute.open',
        targetType: 'Dispute',
        targetId: dispute.id,
        after: { obligationId: obligation.id, category: input.category },
      },
    });
    // Tell the other side (and the raiser's teammates), never the person who raised it.
    const creatorUserId = obligation.participant.creator.userId;
    const recipients = new Set([
      creatorUserId,
      ...(await this.notifications.brandRecipients(
        obligation.participant.campaign.brandId,
      )),
    ]);
    recipients.delete(input.actorUserId);
    const brandId = obligation.participant.campaign.brandId;
    this.posthog?.capture(
      input.actorUserId,
      'dispute_opened',
      {
        dispute_id: dispute.id,
        obligation_id: obligation.id,
        campaign_id: obligation.participant.campaign.id,
        brand_id: brandId,
        category: input.category,
        raised_by: input.actorUserId === creatorUserId ? 'creator' : 'brand',
      },
      { groups: { brand: brandId } },
    );
    await this.notifications.createForUsers(recipients, {
      type: 'payment.dispute.opened',
      title: 'Payment dispute opened',
      body: `${input.subject.trim()}. The payout is on hold until Woosh resolves it.`,
      href: `/app/disputes/${dispute.id}`,
      dedupePrefix: `dispute-open:${dispute.id}`,
    });
    return dispute;
  }

  async listForUser(actorUserId: string) {
    const actor = await this.workspace.getWorkActor(actorUserId);
    const rows = await this.prisma.dispute.findMany({
      where: actor.isPlatformAdmin
        ? undefined
        : {
            OR: [
              { raisedById: actorUserId },
              ...(actor.creatorProfileId
                ? [
                    {
                      obligation: {
                        participant: {
                          creatorProfileId: actor.creatorProfileId,
                        },
                      },
                    },
                  ]
                : []),
              ...(actor.brandIds.length
                ? [
                    {
                      obligation: {
                        participant: {
                          campaign: { brandId: { in: actor.brandIds } },
                        },
                      },
                    },
                  ]
                : []),
            ],
          },
      include: {
        obligation: {
          include: {
            participant: {
              include: {
                creator: true,
                campaign: { include: { brand: true } },
              },
            },
          },
        },
        raisedBy: { select: { name: true, email: true } },
      },
      orderBy: { updatedAt: 'desc' },
    });
    return rows.map((row) => ({
      id: row.id,
      status: row.status,
      category: row.category,
      subject: row.subject,
      description: row.description,
      requestedResolution: row.requestedResolution,
      resolution: row.resolution,
      resolutionType: row.resolutionType,
      responseDueAt: row.responseDueAt,
      resolvedAt: row.resolvedAt,
      createdAt: row.createdAt,
      raisedBy: row.raisedBy,
      obligation: {
        id: row.obligation.id,
        status: row.obligation.status,
        currency: row.obligation.currency,
        campaign: {
          id: row.obligation.participant.campaign.id,
          title: row.obligation.participant.campaign.title,
          brand: {
            id: row.obligation.participant.campaign.brand.id,
            name: row.obligation.participant.campaign.brand.name,
          },
        },
        creator: {
          displayName: row.obligation.participant.creator.displayName,
        },
      },
    }));
  }

  async resolve(input: {
    disputeId: string;
    actorUserId: string;
    resolutionType: DisputeResolutionType;
    resolution: string;
  }) {
    await this.workspace.requirePlatformAdmin(input.actorUserId);
    const dispute = await this.prisma.dispute.findUnique({
      where: { id: input.disputeId },
      include: {
        obligation: {
          include: {
            participant: {
              include: {
                creator: true,
                campaign: { include: { brand: true } },
              },
            },
          },
        },
      },
    });
    if (!dispute || !['OPEN', 'UNDER_REVIEW'].includes(dispute.status)) {
      throw new NotFoundException('Open dispute not found.');
    }
    const nextStatus =
      input.resolutionType === 'RELEASE_PAYOUT' ? 'APPROVED' : 'REVERSED';
    assertTransition(dispute.obligation.status, nextStatus);
    if (nextStatus === 'REVERSED') {
      // Never refund the brand while any transfer for this payment could still land or has landed.
      await this.payouts.assertNoTransferCanLand(dispute.obligationId);
    }
    await this.prisma.$transaction(async (tx) => {
      const resolved = await tx.dispute.updateMany({
        where: { id: dispute.id, status: { in: ['OPEN', 'UNDER_REVIEW'] } },
        data: {
          status: 'RESOLVED',
          resolutionType: input.resolutionType,
          resolution: input.resolution.trim(),
          resolvedById: input.actorUserId,
          resolvedAt: new Date(),
        },
      });
      if (resolved.count !== 1) {
        throw new BadRequestException(
          'This dispute has already been resolved.',
        );
      }
      const moved = await tx.paymentObligation.updateMany({
        where: { id: dispute.obligationId, status: 'DISPUTED' },
        data:
          nextStatus === 'APPROVED'
            ? { status: 'APPROVED', availableAt: new Date() }
            : {
                status: 'REVERSED',
                reversedAt: new Date(),
                reversalReason: input.resolution.trim(),
              },
      });
      if (moved.count !== 1) {
        throw new BadRequestException(
          'Payment changed while resolving the dispute; refresh and try again.',
        );
      }
      if (nextStatus === 'REVERSED') {
        // Compensation + commission go back to the brand; the commission is not earned.
        const amount = obligationBrandTotal(dispute.obligation);
        const brandId = dispute.obligation.participant.campaign.brandId;
        await tx.brandWallet.update({
          where: { brandId },
          data: { balance: { increment: amount } },
        });
        await tx.ledgerTransaction.create({
          data: {
            obligationId: dispute.obligationId,
            type: 'REFUND',
            amount,
            currency: dispute.obligation.currency,
            status: 'SUCCEEDED',
            provider: 'woosh_ledger',
            providerReference: `dispute_refund_${dispute.id}`,
            idempotencyKey: `dispute_refund_${dispute.id}`,
            completedAt: new Date(),
            metadata: { brandId, disputeId: dispute.id },
          },
        });
        await reverseCommission(
          tx,
          dispute.obligationId,
          `Dispute ${dispute.id} refunded to brand`,
        );
      }
    });
    await this.prisma.auditEvent.create({
      data: {
        actorId: input.actorUserId,
        action: 'payment.dispute.resolve',
        targetType: 'Dispute',
        targetId: dispute.id,
        after: {
          resolutionType: input.resolutionType,
          obligationStatus: nextStatus,
        },
      },
    });
    const resolvedFor = {
      type: 'payment.dispute.resolved',
      title: 'Payment dispute resolved',
      body: input.resolution.trim().slice(0, 160),
      href: `/app/disputes/${dispute.id}`,
    };
    await this.notifications.create({
      ...resolvedFor,
      userId: dispute.obligation.participant.creator.userId,
      dedupeKey: `dispute-resolved:${dispute.id}`,
    });
    await this.notifications.notifyBrand(
      dispute.obligation.participant.campaign.brandId,
      {
        ...resolvedFor,
        dedupePrefix: `dispute-resolved:${dispute.id}:brand`,
        excludeUserId: dispute.obligation.participant.creator.userId,
      },
    );
    const disputeBrandId = dispute.obligation.participant.campaign.brandId;
    // Attributed to whoever raised it, so it pairs with their dispute_opened.
    this.posthog?.capture(
      dispute.raisedById,
      'dispute_resolved',
      {
        dispute_id: dispute.id,
        obligation_id: dispute.obligationId,
        campaign_id: dispute.campaignId,
        brand_id: disputeBrandId,
        category: dispute.category,
        resolution_type: input.resolutionType,
        hours_to_resolve: Math.round(
          (Date.now() - dispute.createdAt.getTime()) / 36e5,
        ),
        resolved_by: input.actorUserId,
      },
      { groups: { brand: disputeBrandId } },
    );
    return this.prisma.dispute.findUniqueOrThrow({ where: { id: dispute.id } });
  }
}
