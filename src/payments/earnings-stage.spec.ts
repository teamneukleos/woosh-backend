import { earningsStage } from './present';

const now = new Date('2026-11-27T12:00:00Z');
const future = new Date('2026-11-29T12:00:00Z');
const past = new Date('2026-11-26T12:00:00Z');

describe('earningsStage', () => {
  it.each([
    ['COMMITTED', null, 'reserved'],
    // Some deliverables approved, others outstanding: still reserved, not yet earned.
    ['APPROVED', null, 'reserved'],
    ['APPROVED', future, 'pending'],
    ['APPROVED', past, 'processing'],
    ['PROCESSING', past, 'processing'],
    ['PAID', past, 'paid'],
    ['FAILED', past, 'attention'],
    ['DISPUTED', future, 'attention'],
    ['REVERSED', past, 'attention'],
  ] as const)('%s with release %s is %s', (status, availableAt, expected) => {
    expect(earningsStage({ status, availableAt }, now)).toBe(expected);
  });

  it('never reports reserved, failed, disputed or reversed money as paid', () => {
    for (const status of [
      'COMMITTED',
      'FAILED',
      'DISPUTED',
      'REVERSED',
    ] as const) {
      expect(earningsStage({ status, availableAt: past }, now)).not.toBe(
        'paid',
      );
    }
  });
});

describe('earningsStage with temporary immediate withdrawals', () => {
  const FLAG = 'WOOSH_TEMP_IMMEDIATE_PAYOUT_RELEASE';
  const original = process.env[FLAG];
  afterEach(() => {
    if (original === undefined) delete process.env[FLAG];
    else process.env[FLAG] = original;
  });

  it('shows released, untransferred earnings as ready (not processing) when on', () => {
    process.env[FLAG] = 'true';
    expect(earningsStage({ status: 'APPROVED', availableAt: past }, now)).toBe(
      'ready',
    );
    expect(
      earningsStage({ status: 'APPROVED', availableAt: future }, now),
    ).toBe('pending');
    expect(
      earningsStage({ status: 'PROCESSING', availableAt: past }, now),
    ).toBe('processing');
    expect(earningsStage({ status: 'PAID', availableAt: past }, now)).toBe(
      'paid',
    );
    expect(earningsStage({ status: 'FAILED', availableAt: past }, now)).toBe(
      'attention',
    );
  });

  it('keeps the original processing stage when off', () => {
    delete process.env[FLAG];
    expect(earningsStage({ status: 'APPROVED', availableAt: past }, now)).toBe(
      'processing',
    );
  });
});
