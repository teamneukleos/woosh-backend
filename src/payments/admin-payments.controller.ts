import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { WorkspaceService } from '../organisation/workspace.service';
import { AuthorizePayoutRecoveryDto } from './dto/authorize-payout-recovery.dto';
import { ResolveDisputeDto } from './dto/resolve-dispute.dto';
import { CommissionRevenueQueryDto } from './dto/commission-revenue-query.dto';
import { UpdateCommissionRateDto } from './dto/update-commission-rate.dto';
import { CommissionService } from './commission.service';
import { DisputesService } from './disputes.service';
import { PayoutService } from './payout.service';
import { WebhooksService } from './webhooks.service';

@ApiTags('admin')
@ApiBearerAuth('access-token')
@UseGuards(JwtAuthGuard)
@Controller('admin')
export class AdminPaymentsController {
  constructor(
    private readonly payouts: PayoutService,
    private readonly disputes: DisputesService,
    private readonly webhooks: WebhooksService,
    private readonly workspace: WorkspaceService,
    private readonly commission: CommissionService,
  ) {}

  @Get('commission')
  @ApiOperation({
    summary: 'Current global Woosh commission rate',
    description:
      'Platform admin. Includes when it was last changed and by whom (null until first saved; no row means 0%).',
  })
  getCommission(@CurrentUser() user: { id: string }) {
    return this.commission.getGlobal(user.id);
  }

  @Put('commission')
  @ApiOperation({
    summary: 'Set the global Woosh commission rate',
    description:
      'Platform admin. Applies only to creators accepted after the change; existing payments keep the rate and amounts they were created with. Audited.',
  })
  setCommission(
    @CurrentUser() user: { id: string },
    @Body() body: UpdateCommissionRateDto,
  ) {
    return this.commission.setGlobal(user.id, body.ratePercent);
  }

  @Get('commission/revenue')
  @ApiOperation({
    summary: 'Woosh commission revenue and transaction history',
    description:
      'Platform admin. From the commission (FEE) ledger only: pending, earned, reversed and net earned totals, plus paginated history. Dates are the day the commission was charged, Lagos time.',
  })
  commissionRevenue(
    @CurrentUser() user: { id: string },
    @Query() query: CommissionRevenueQueryDto,
  ) {
    return this.commission.revenue(user.id, query);
  }

  @Post('payouts/reconcile')
  @ApiOperation({
    summary: 'Reconcile creator withdrawals still with Paystack',
    description:
      'Platform admin. Checks PROCESSING payouts older than 30 minutes with Paystack by their own reference and settles confirmed outcomes. Never starts a transfer: only creators start withdrawals.',
  })
  async reconcile(@CurrentUser() user: { id: string }) {
    await this.workspace.requirePlatformAdmin(user.id);
    return this.payouts.reconcileProcessing();
  }

  @Post('payouts/:id/open-window')
  @ApiOperation({
    summary: 'Set availableAt to now (local only)',
    description: 'Skips the 72-hour wait so Swagger can exercise payouts. Never works in production.',
  })
  openWindow(@CurrentUser() user: { id: string }, @Param('id') id: string) {
    return this.payouts.openReleaseWindow(id, user.id);
  }

  @Post('payouts/:id/authorize-recovery')
  @ApiOperation({
    summary: 'Authorise one new transfer attempt after a Paystack-confirmed failure',
    description:
      'Platform admin. Re-checks the failed reference with Paystack first. Sends nothing; the creator’s next withdrawal uses the authorisation exactly once with a new reference.',
  })
  authorizeRecovery(
    @CurrentUser() user: { id: string },
    @Param('id') id: string,
    @Body() body: AuthorizePayoutRecoveryDto,
  ) {
    return this.payouts.authorizeRecoveryAttempt({
      obligationId: id,
      adminUserId: user.id,
      reason: body.reason,
    });
  }

  @Post('disputes/:id/resolve')
  @ApiOperation({
    summary: 'Resolve a payment dispute',
    description:
      'RELEASE_PAYOUT returns the obligation to APPROVED with availableAt now. REFUND_BRAND credits that brand’s wallet only — never another client.',
  })
  resolve(
    @CurrentUser() user: { id: string },
    @Param('id') id: string,
    @Body() body: ResolveDisputeDto,
  ) {
    return this.disputes.resolve({
      disputeId: id,
      actorUserId: user.id,
      resolutionType: body.resolutionType,
      resolution: body.resolution,
    });
  }

  @Get('webhooks/failed')
  @ApiOperation({ summary: 'Failed Paystack webhook events' })
  failedWebhooks(@CurrentUser() user: { id: string }) {
    return this.webhooks.listFailed(user.id);
  }

  @Post('webhooks/:id/replay')
  @ApiOperation({ summary: 'Replay a failed Paystack webhook' })
  replay(@CurrentUser() user: { id: string }, @Param('id') id: string) {
    return this.webhooks.replay(id, user.id);
  }
}
