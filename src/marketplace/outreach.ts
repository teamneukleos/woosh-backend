import type { PrismaService } from '../prisma/prisma.service';

/**
 * Outreach state for brief invitations to unclaimed prospects.
 *
 * No new columns: the state is derived from the invitation, the prospect and two
 * append-only AuditEvent actions on the BriefInvitation:
 *   - EMAIL_AUDIT_ACTION: what Resend did with the claim email (sent / failed / not_configured)
 *   - OUTREACH_AUDIT_ACTION: an admin confirming manual contact, or undoing that
 * The latest event of each action wins.
 */
export const EMAIL_AUDIT_ACTION = 'brief.invite.email';
export const OUTREACH_AUDIT_ACTION = 'brief.invite.outreach';

export type EmailResult = 'sent' | 'failed' | 'not_configured';
export const OUTREACH_CHANNELS = [
  'INSTAGRAM_DM',
  'TEXT',
  'EMAIL',
  'OTHER',
] as const;
export type OutreachChannel = (typeof OUTREACH_CHANNELS)[number];

export type OutreachState =
  /** The creator has claimed their profile; the invitation is on their account. */
  | 'CLAIMED'
  /** An admin confirmed they contacted the creator. */
  | 'CONTACTED'
  /** Resend accepted the claim email. */
  | 'EMAIL_SENT'
  /** Woosh admin needs to contact the creator (no email, or the email failed). */
  | 'AWAITING_OUTREACH'
  /** Email prospect invited before send results were recorded. */
  | 'EMAIL_UNCONFIRMED';

export type OutreachReason = 'NO_EMAIL' | 'EMAIL_FAILED' | null;

type OutreachEvent = {
  state: 'CONTACTED' | 'AWAITING_OUTREACH';
  channel: OutreachChannel | null;
  note: string | null;
  at: Date;
  actorName: string | null;
};

type EmailEvent = { result: EmailResult; at: Date };

export type InvitationOutreachEvents = {
  outreach: OutreachEvent | null;
  email: EmailEvent | null;
};

export type InvitationOutreach = {
  state: OutreachState;
  reason: OutreachReason;
  contactedAt: Date | null;
  contactedBy: string | null;
  channel: OutreachChannel | null;
  note: string | null;
  emailResult: EmailResult | null;
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Latest email and outreach events per invitation id. */
export async function loadOutreachEvents(
  prisma: Pick<PrismaService, 'auditEvent'>,
  invitationIds: string[],
) {
  const byId = new Map<string, InvitationOutreachEvents>();
  if (!invitationIds.length) return byId;
  const events = await prisma.auditEvent.findMany({
    where: {
      targetType: 'BriefInvitation',
      targetId: { in: invitationIds },
      action: { in: [EMAIL_AUDIT_ACTION, OUTREACH_AUDIT_ACTION] },
    },
    orderBy: { createdAt: 'desc' },
    select: {
      targetId: true,
      action: true,
      after: true,
      createdAt: true,
      actor: { select: { name: true, email: true } },
    },
  });
  for (const event of events) {
    const entry = byId.get(event.targetId) ?? { outreach: null, email: null };
    const after = record(event.after);
    if (event.action === OUTREACH_AUDIT_ACTION && !entry.outreach) {
      const channel = OUTREACH_CHANNELS.includes(
        after.channel as OutreachChannel,
      )
        ? (after.channel as OutreachChannel)
        : null;
      entry.outreach = {
        state: after.state === 'CONTACTED' ? 'CONTACTED' : 'AWAITING_OUTREACH',
        channel,
        note: typeof after.note === 'string' ? after.note : null,
        at: event.createdAt,
        actorName: event.actor?.name || event.actor?.email || null,
      };
    }
    if (event.action === EMAIL_AUDIT_ACTION && !entry.email) {
      const result = after.result;
      entry.email = {
        result:
          result === 'sent' || result === 'not_configured' ? result : 'failed',
        at: event.createdAt,
      };
    }
    byId.set(event.targetId, entry);
  }
  return byId;
}

export function deriveOutreach(input: {
  claimed: boolean;
  hasEmail: boolean;
  events?: InvitationOutreachEvents;
}): InvitationOutreach {
  const outreach = input.events?.outreach ?? null;
  const email = input.events?.email ?? null;
  const contacted = outreach?.state === 'CONTACTED' ? outreach : null;
  const base = {
    contactedAt: contacted?.at ?? null,
    contactedBy: contacted?.actorName ?? null,
    channel: contacted?.channel ?? null,
    note: contacted?.note ?? null,
    emailResult: email?.result ?? null,
  };
  if (input.claimed) return { state: 'CLAIMED', reason: null, ...base };
  if (contacted) return { state: 'CONTACTED', reason: null, ...base };
  if (!input.hasEmail)
    return { state: 'AWAITING_OUTREACH', reason: 'NO_EMAIL', ...base };
  if (email?.result === 'sent')
    return { state: 'EMAIL_SENT', reason: null, ...base };
  if (email)
    return { state: 'AWAITING_OUTREACH', reason: 'EMAIL_FAILED', ...base };
  return { state: 'EMAIL_UNCONFIRMED', reason: null, ...base };
}

export function hasContactEmail(
  prospect: { contactEmail: string | null } | null,
) {
  return Boolean(prospect?.contactEmail?.trim());
}
