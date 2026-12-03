import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { FinancialDocumentType } from '@prisma/client';
import { obligationBrandTotal } from '../common/fees';
import { canAccessFinancialDocument } from '../common/payments-policy';
import { WorkspaceService } from '../organisation/workspace.service';
import { PrismaService } from '../prisma/prisma.service';
import { presentMoney } from './present';
import { renderFinancialDocumentPdf } from './pdf';

function presentDocument(document: {
  id: string;
  documentNumber: string;
  type: FinancialDocumentType;
  currency: string;
  grossAmount: { toNumber?: () => number } | number;
  feeAmount: { toNumber?: () => number } | number;
  netAmount: { toNumber?: () => number } | number;
  generatedAt: Date;
  periodStart: Date | null;
  periodEnd: Date | null;
  snapshot: unknown;
  /** The payment a brand receipt is for: its snapshotted commission rate. */
  obligation?: { platformFeeRateBps: number | null } | null;
}) {
  const receipt = document.type === FinancialDocumentType.BRAND_RECEIPT;
  return {
    id: document.id,
    documentNumber: document.documentNumber,
    type: document.type,
    currency: document.currency,
    grossAmount: presentMoney(document.grossAmount),
    feeAmount: presentMoney(document.feeAmount),
    netAmount: presentMoney(document.netAmount),
    /**
     * Brand receipts: the rate the receipt's payment was accepted at (receipts from before
     * rates were snapshotted were all 0%), and what the brand paid: compensation + fee.
     * Both come from stored records; nothing is recalculated.
     */
    // No linked payment (e.g. it was removed): the rate is unknown, so none is shown.
    feeRateBps:
      receipt && document.obligation
        ? (document.obligation.platformFeeRateBps ?? 0)
        : null,
    brandTotal: receipt
      ? obligationBrandTotal({
          grossAmount: document.grossAmount,
          platformFee: document.feeAmount,
        })
      : null,
    generatedAt: document.generatedAt,
    periodStart: document.periodStart,
    periodEnd: document.periodEnd,
    snapshot: document.snapshot,
  };
}

const RATE_SELECT = { obligation: { select: { platformFeeRateBps: true } } };

/** Removes any per-line fee from a stored snapshot (statements generated before Stage 2). */
function withoutLineFees(snapshot: unknown) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    return snapshot;
  }
  const record = snapshot as Record<string, unknown>;
  if (!Array.isArray(record.lines)) return snapshot;
  return {
    ...record,
    lines: record.lines.map((line: unknown) => {
      if (!line || typeof line !== 'object' || Array.isArray(line)) return line;
      const { fee, ...rest } = line as Record<string, unknown>;
      void fee;
      return rest;
    }),
  };
}

/**
 * A creator's view of a financial document (their statements, and the payout receipts they
 * appear on): compensation and payout only. Woosh's commission, which is charged to the
 * brand, is never shown to the creator.
 */
function presentDocumentForCreator(
  document: Parameters<typeof presentDocument>[0],
) {
  const { feeAmount, feeRateBps, brandTotal, ...creatorView } =
    presentDocument(document);
  void feeAmount;
  void feeRateBps;
  void brandTotal;
  return { ...creatorView, snapshot: withoutLineFees(creatorView.snapshot) };
}

@Injectable()
export class DocumentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly workspace: WorkspaceService,
  ) {}

  async listCreator(creatorProfileId: string) {
    const rows = await this.prisma.financialDocument.findMany({
      where: { creatorProfileId },
      orderBy: { generatedAt: 'desc' },
      take: 50,
    });
    return rows.map((row) => presentDocumentForCreator(row));
  }

  async listBrand(userId: string, brandId: string) {
    await this.workspace.requireBrandAccess(userId, brandId);
    const rows = await this.prisma.financialDocument.findMany({
      where: { brandId },
      orderBy: { generatedAt: 'desc' },
      take: 50,
      include: RATE_SELECT,
    });
    return rows.map((row) => presentDocument(row));
  }

  async getForActor(documentId: string, userId: string) {
    const [actor, document] = await Promise.all([
      this.workspace.getWorkActor(userId),
      this.prisma.financialDocument.findUnique({
        where: { id: documentId },
        include: RATE_SELECT,
      }),
    ]);
    if (!document) throw new NotFoundException('Document not found.');
    const allowed = canAccessFinancialDocument({
      isPlatformAdmin: actor.isPlatformAdmin,
      actorCreatorProfileId: actor.creatorProfileId,
      actorBrandIds: actor.brandIds,
      documentCreatorProfileId: document.creatorProfileId,
      documentBrandId: document.brandId,
    });
    if (!allowed)
      throw new ForbiddenException('You cannot access this document.');
    // Admins and the brand's own team see the full document; anyone else allowed in is the
    // creator it names, who sees no commission.
    const fullView =
      actor.isPlatformAdmin ||
      (!!document.brandId && actor.brandIds.includes(document.brandId));
    return fullView
      ? presentDocument(document)
      : presentDocumentForCreator(document);
  }

  async pdfForActor(documentId: string, userId: string) {
    const document = await this.getForActor(documentId, userId);
    const bytes = await renderFinancialDocumentPdf(document);
    return { bytes, documentNumber: document.documentNumber };
  }

  async createCreatorStatement(
    creatorProfileId: string,
    year: number,
    month: number,
  ) {
    const periodStart = new Date(Date.UTC(year, month - 1, 1));
    const periodEnd = new Date(Date.UTC(year, month, 1));
    const obligations = await this.prisma.paymentObligation.findMany({
      where: {
        participant: { creatorProfileId },
        status: 'PAID',
        paidAt: { gte: periodStart, lt: periodEnd },
      },
      include: {
        participant: {
          include: {
            creator: { select: { displayName: true } },
            campaign: { include: { brand: { select: { name: true } } } },
          },
        },
      },
      orderBy: { paidAt: 'asc' },
    });

    const creator = await this.prisma.creatorProfile.findUnique({
      where: { id: creatorProfileId },
      select: { displayName: true },
    });
    if (!creator) throw new NotFoundException('Creator profile not found.');

    const gross = obligations.reduce(
      (sum, row) => sum + presentMoney(row.grossAmount),
      0,
    );
    const net = obligations.reduce(
      (sum, row) => sum + presentMoney(row.netAmount),
      0,
    );
    const currency = obligations[0]?.currency ?? 'NGN';
    const periodKey = `${year}${String(month).padStart(2, '0')}`;
    const suffix = creatorProfileId.slice(-6).toUpperCase();
    const dedupeKey = `statement:${creatorProfileId}:${periodKey}`;

    const snapshot = {
      year,
      month,
      creator: creator.displayName,
      lines: obligations.map((row) => ({
        date: row.paidAt?.toISOString() ?? null,
        campaign: row.participant.campaign.title,
        brand: row.participant.campaign.brand.name,
        gross: presentMoney(row.grossAmount),
        net: presentMoney(row.netAmount),
        currency: row.currency,
      })),
    };

    const document = await this.prisma.financialDocument.upsert({
      where: { dedupeKey },
      create: {
        documentNumber: `WO-STMT-${periodKey}-${suffix}`,
        type: FinancialDocumentType.CREATOR_STATEMENT,
        creatorProfileId,
        periodStart,
        periodEnd,
        currency,
        grossAmount: gross,
        // Woosh's commission is charged to the brand, never deducted from the creator.
        feeAmount: 0,
        netAmount: net,
        dedupeKey,
        snapshot,
      },
      update: {
        currency,
        grossAmount: gross,
        feeAmount: 0,
        netAmount: net,
        snapshot,
        generatedAt: new Date(),
      },
    });
    return presentDocumentForCreator(document);
  }
}
