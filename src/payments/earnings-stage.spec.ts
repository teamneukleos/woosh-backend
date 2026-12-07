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
    // Hold over and nothing sent yet: the creator withdraws it.
    ['APPROVED', past, 'ready'],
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

describe('earningsStage after the temporary flag was retired', () => {
  const RETIRED_FLAG = 'WOOSH_TEMP_IMMEDIATE_PAYOUT_RELEASE';
  const original = process.env[RETIRED_FLAG];
  afterEach(() => {
    if (original === undefined) delete process.env[RETIRED_FLAG];
    else process.env[RETIRED_FLAG] = original;
  });

  it.each([undefined, 'true', 'false'])(
    'ignores the flag (%s): released earnings are ready, held earnings pending',
    (value) => {
      if (value === undefined) delete process.env[RETIRED_FLAG];
      else process.env[RETIRED_FLAG] = value;
      expect(
        earningsStage({ status: 'APPROVED', availableAt: past }, now),
      ).toBe('ready');
      expect(
        earningsStage({ status: 'APPROVED', availableAt: future }, now),
      ).toBe('pending');
    },
  );
});
