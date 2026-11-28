import {
  EMAIL_AUDIT_ACTION,
  OUTREACH_AUDIT_ACTION,
  deriveOutreach,
  loadOutreachEvents,
} from './outreach';

describe('deriveOutreach', () => {
  const contacted = {
    state: 'CONTACTED' as const,
    channel: 'INSTAGRAM_DM' as const,
    note: 'From @joinwoosh',
    at: new Date('2026-11-28T10:00:00Z'),
    actorName: 'Ops',
  };

  it('puts email-less invites in the admin outreach queue', () => {
    expect(deriveOutreach({ claimed: false, hasEmail: false })).toMatchObject({
      state: 'AWAITING_OUTREACH',
      reason: 'NO_EMAIL',
    });
  });

  it('only reports contacted after an admin confirms it', () => {
    expect(
      deriveOutreach({
        claimed: false,
        hasEmail: false,
        events: { outreach: contacted, email: null },
      }),
    ).toMatchObject({
      state: 'CONTACTED',
      channel: 'INSTAGRAM_DM',
      contactedBy: 'Ops',
      contactedAt: contacted.at,
    });
  });

  it('goes back to awaiting outreach when an admin undoes contacted', () => {
    expect(
      deriveOutreach({
        claimed: false,
        hasEmail: false,
        events: {
          outreach: { ...contacted, state: 'AWAITING_OUTREACH', channel: null },
          email: null,
        },
      }),
    ).toMatchObject({ state: 'AWAITING_OUTREACH', contactedAt: null });
  });

  it('reports email sent only when Resend accepted it', () => {
    const at = new Date();
    expect(
      deriveOutreach({
        claimed: false,
        hasEmail: true,
        events: { outreach: null, email: { result: 'sent', at } },
      }).state,
    ).toBe('EMAIL_SENT');
    for (const result of ['failed', 'not_configured'] as const) {
      expect(
        deriveOutreach({
          claimed: false,
          hasEmail: true,
          events: { outreach: null, email: { result, at } },
        }),
      ).toMatchObject({ state: 'AWAITING_OUTREACH', reason: 'EMAIL_FAILED' });
    }
  });

  it('does not claim an email was sent for older invites without a record', () => {
    expect(deriveOutreach({ claimed: false, hasEmail: true }).state).toBe(
      'EMAIL_UNCONFIRMED',
    );
  });

  it('claimed wins over every other state', () => {
    expect(
      deriveOutreach({
        claimed: true,
        hasEmail: false,
        events: { outreach: contacted, email: null },
      }).state,
    ).toBe('CLAIMED');
  });
});

describe('loadOutreachEvents', () => {
  it('keeps only the latest event of each kind per invitation', async () => {
    const findMany = jest.fn().mockResolvedValue([
      {
        targetId: 'inv_1',
        action: OUTREACH_AUDIT_ACTION,
        after: { state: 'AWAITING_OUTREACH' },
        createdAt: new Date('2026-11-28T12:00:00Z'),
        actor: { name: 'Ops', email: 'ops@woosh.test' },
      },
      {
        targetId: 'inv_1',
        action: OUTREACH_AUDIT_ACTION,
        after: { state: 'CONTACTED', channel: 'TEXT' },
        createdAt: new Date('2026-11-28T11:00:00Z'),
        actor: { name: 'Ops', email: 'ops@woosh.test' },
      },
      {
        targetId: 'inv_1',
        action: EMAIL_AUDIT_ACTION,
        after: { result: 'sent' },
        createdAt: new Date('2026-11-28T10:00:00Z'),
        actor: null,
      },
    ]);
    const events = await loadOutreachEvents(
      { auditEvent: { findMany } } as never,
      ['inv_1'],
    );
    expect(events.get('inv_1')?.outreach?.state).toBe('AWAITING_OUTREACH');
    expect(events.get('inv_1')?.email?.result).toBe('sent');
  });

  it('skips the query when there is nothing to load', async () => {
    const findMany = jest.fn();
    await loadOutreachEvents({ auditEvent: { findMany } } as never, []);
    expect(findMany).not.toHaveBeenCalled();
  });
});
