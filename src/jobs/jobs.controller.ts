import { Controller, Post, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { CronGuard } from '../common/guards/cron.guard';
import { SocialOAuthService } from '../creator/social-oauth.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PayoutService } from '../payments/payout.service';
import { CreatorMediaService } from './creator-media.service';
import { CreatorStrengthService } from './creator-strength.service';
import { WorkRemindersService } from './work-reminders.service';

@ApiTags('internal')
@ApiSecurity('cron')
@UseGuards(CronGuard)
@Controller('internal')
export class JobsController {
  constructor(
    private readonly oauth: SocialOAuthService,
    private readonly payouts: PayoutService,
    private readonly notifications: NotificationsService,
    private readonly reminders: WorkRemindersService,
    private readonly creatorMedia: CreatorMediaService,
    private readonly creatorStrength: CreatorStrengthService,
  ) {}

  @Post('social-metrics')
  @ApiOperation({
    summary: 'Refresh stale ACTIVE social metrics',
    description: 'Bearer WOOSH_CRON_SECRET. Accounts not synced in 24 hours.',
  })
  socialMetrics() {
    return this.oauth.refreshDue();
  }

  @Post('creator-media')
  @ApiOperation({
    summary: 'Copy creator avatars and post previews to our media storage',
    description:
      'Bearer WOOSH_CRON_SECRET. Hourly. Re-reads Instagram business_discovery for the creators refreshed longest ago (about a week), stores the avatar and the three post previews on S3 (MEDIA_BASE_URL) and updates their metrics.',
  })
  creatorMediaRefresh() {
    return this.creatorMedia.run();
  }

  @Post('creator-strength')
  @ApiOperation({
    summary: 'Recompute the Creator Strength Score for every creator',
    description:
      'Bearer WOOSH_CRON_SECRET. Daily. Ranks every Instagram creator with stored post data and saves strengthScore and its breakdown where they changed.',
  })
  creatorStrengthRefresh() {
    return this.creatorStrength.run();
  }

  @Post('work-reminders')
  @ApiOperation({
    summary: 'Expire invitations and remind creators about due work',
  })
  workReminders() {
    return this.reminders.run();
  }

  @Post('weekly-digests')
  @ApiOperation({
    summary: 'Email last week’s in-app notifications to opted-in users',
  })
  weeklyDigests() {
    return this.notifications.sendWeeklyDigests();
  }

  @Post('payout-reconciliation')
  @ApiOperation({
    summary: 'Reconcile creator withdrawals still with Paystack',
    description:
      'Optional safety net for lost webhooks: checks PROCESSING payouts older than 30 minutes by their own Paystack reference. Never starts a transfer; creators start withdrawals themselves.',
  })
  payoutReconciliation() {
    return this.payouts.reconcileProcessing();
  }
}
