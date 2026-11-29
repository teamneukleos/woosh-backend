jest.mock('@nestjs/schedule', () => ({
  Cron: () => () => undefined,
  CronExpression: { EVERY_MINUTE: '* * * * *' },
}));

import { BriefsService } from './briefs.service';

describe('BriefsService.presentBrief', () => {
  const service = new BriefsService(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  const base = {
    id: 'brief_1',
    brandId: 'brand_1',
    title: 'Lagos launch reels',
    description: 'Three reels.',
    objective: null,
    category: 'Beauty',
    status: 'OPEN' as const,
    distribution: 'OPEN' as const,
    rateMode: 'RANGE_NEGOTIABLE' as const,
    rateAmount: null,
    rateMin: '100000',
    rateMax: '180000',
    currency: 'NGN',
    channels: ['INSTAGRAM' as const],
    deliverables: [{ title: 'Reel', channel: 'INSTAGRAM' }],
    applicationDeadline: null,
    maxCreators: null,
    eligibility: { minFollowers: 10000 },
    duplicatedFromId: null,
    replacedById: null,
    publishedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  it('returns the usage rights and timing the brand entered', () => {
    const presented = service.presentBrief({
      ...base,
      rights: { usage: 'Organic usage for 30 days' },
      timing: { postingWindow: '1–15 October', contentDue: '20 September' },
    });
    expect(presented.rights).toEqual({ usage: 'Organic usage for 30 days' });
    expect(presented.timing).toEqual({
      postingWindow: '1–15 October',
      contentDue: '20 September',
    });
    expect(presented.rateMin).toBe(100000);
    expect(presented.rateMax).toBe(180000);
  });

  it('returns null rights and timing when none were entered', () => {
    const presented = service.presentBrief({
      ...base,
      rights: null,
      timing: null,
    });
    expect(presented.rights).toBeNull();
    expect(presented.timing).toBeNull();
  });
});
