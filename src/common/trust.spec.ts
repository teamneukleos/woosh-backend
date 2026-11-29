import { automatedBriefChecks, moderationPath } from './trust';

describe('brief moderation policy', () => {
  it('queues the first brief from a verified organisation', () => {
    expect(
      moderationPath({
        orgVerified: true,
        isFirstCampaign: true,
        rateAnomaly: false,
      }),
    ).toBe('admin_review_queue');
  });

  it('auto-publishes established verified organisations after clean checks', () => {
    expect(
      moderationPath({
        orgVerified: true,
        isFirstCampaign: false,
        rateAnomaly: false,
      }),
    ).toBe('auto_publish');
  });

  it('always queues a replacement brief, even for an established verified organisation', () => {
    expect(
      moderationPath({
        orgVerified: true,
        isFirstCampaign: false,
        rateAnomaly: false,
        isReplacement: true,
      }),
    ).toBe('admin_review_queue');
    // Policy and rate flags still take precedence.
    expect(
      moderationPath({
        orgVerified: true,
        isFirstCampaign: false,
        rateAnomaly: true,
        isReplacement: true,
      }),
    ).toBe('rate_anomaly_flag');
  });

  it('flags prohibited categories and anomalous rates', () => {
    const prohibited = automatedBriefChecks({
      title: 'Casino launch',
      description: 'Create social posts for our new gambling product.',
      currency: 'NGN',
      rates: [250_000],
    });
    expect(prohibited.prohibitedCategory).toBe(true);
    expect(
      moderationPath({
        orgVerified: true,
        isFirstCampaign: false,
        rateAnomaly: prohibited.rateAnomaly,
        prohibitedCategory: prohibited.prohibitedCategory,
      }),
    ).toBe('policy_flag');
  });
});
