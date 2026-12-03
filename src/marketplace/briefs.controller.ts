import {
  Body,
  Controller,
  Get,
  Headers,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RequireOrg, RequirePermission } from '../organisation/decorators/require-permission.decorator';
import { WorkspaceGuard } from '../organisation/guards/workspace.guard';
import { BriefsService } from './briefs.service';
import { CreateBriefDto } from './dto/create-brief.dto';
import { InviteToBriefDto } from './dto/invite-brief.dto';
import { UpdateBriefDraftDto } from './dto/update-brief.dto';

@ApiTags('briefs')
@ApiBearerAuth('access-token')
@ApiHeader({ name: 'X-Brand-Id', required: false })
@UseGuards(JwtAuthGuard, WorkspaceGuard)
@Controller('briefs')
export class BriefsController {
  constructor(private readonly briefs: BriefsService) {}

  @Get()
  @RequireOrg()
  @ApiOperation({
    summary: 'List briefs for the active brand',
    description: 'Platform admins with no brand header see recent briefs across all brands.',
  })
  list(
    @CurrentUser() user: { id: string },
    @Query('brandId') brandId?: string,
    @Headers('x-brand-id') headerBrandId?: string,
  ) {
    return this.briefs.listForBrand(user.id, headerBrandId || brandId);
  }

  @Get('applications')
  @RequireOrg()
  @ApiOperation({
    summary: 'Active applications for the current brand',
    description: 'APPLIED and SHORTLISTED creators across this brand’s briefs.',
  })
  listApplications(
    @CurrentUser() user: { id: string },
    @Query('brandId') brandId?: string,
    @Headers('x-brand-id') headerBrandId?: string,
  ) {
    return this.briefs.listActiveApplications(user.id, headerBrandId || brandId);
  }

  @Get('commission-policy')
  @ApiOperation({
    summary: 'Current Woosh platform fee rate for brands',
    description:
      'Brand/agency members and platform admins. The fee is charged to the brand on top of the compensation agreed with each creator; the exact amount is shown and snapshotted when a creator is accepted.',
  })
  commissionPolicy(@CurrentUser() user: { id: string }) {
    return this.briefs.commissionPolicy(user.id);
  }

  @Post()
  @RequirePermission('briefs.manage')
  @ApiOperation({
    summary: 'Create a draft brief',
    description: 'RANGE_NEGOTIABLE needs rateMin and rateMax. Other modes need a positive rateAmount.',
  })
  create(
    @CurrentUser() user: { id: string },
    @Body() body: CreateBriefDto,
    @Headers('x-brand-id') headerBrandId?: string,
  ) {
    return this.briefs.create(user.id, body, headerBrandId);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get a brief (brand roster or invited/open creator)' })
  get(@CurrentUser() user: { id: string }, @Param('id') id: string) {
    return this.briefs.get(user.id, id);
  }

  @Patch(':id')
  @RequirePermission('briefs.manage')
  @ApiOperation({
    summary: 'Edit a draft brief',
    description:
      'DRAFT only. Published briefs are never edited: duplicate them instead. Only the fields sent change.',
  })
  updateDraft(
    @CurrentUser() user: { id: string },
    @Param('id') id: string,
    @Body() body: UpdateBriefDraftDto,
  ) {
    return this.briefs.updateDraft(user.id, id, body);
  }

  @Post(':id/duplicate')
  @RequirePermission('briefs.manage')
  @ApiOperation({
    summary: 'Duplicate a published brief into a new draft replacement',
    description:
      'Copies the brief content only. Invitations, applications, offers and campaigns stay with the original, which is unchanged.',
  })
  duplicate(@CurrentUser() user: { id: string }, @Param('id') id: string) {
    return this.briefs.duplicate(user.id, id);
  }

  @Post(':id/publish')
  @RequirePermission('briefs.manage')
  @ApiOperation({
    summary: 'Publish a draft brief',
    description:
      'First brief, unverified org, flagged copy, or a replacement goes to PENDING_MODERATION. Established verified orgs auto-open. Approving a replacement pauses the brief it replaces.',
  })
  publish(@CurrentUser() user: { id: string }, @Param('id') id: string) {
    return this.briefs.publish(user.id, id);
  }

  @Post(':id/close')
  @RequirePermission('briefs.manage')
  @ApiOperation({ summary: 'Close a brief and stop new applications' })
  close(
    @CurrentUser() user: { id: string },
    @Param('id') id: string,
  ) {
    return this.briefs.closeBrief(user.id, id);
  }

  @Post(':id/invites')
  @RequirePermission('briefs.manage')
  @ApiOperation({
    summary: 'Invite a claimed creator or unclaimed account to this brief',
    description:
      'Unclaimed accounts get a claim email. They must finish profile setup before they can apply.',
  })
  invite(
    @CurrentUser() user: { id: string },
    @Param('id') id: string,
    @Body() body: InviteToBriefDto,
  ) {
    return this.briefs.invite(user.id, id, {
      creatorProfileId: body.creatorProfileId,
      prospectId: body.prospectId,
      message: body.message,
    });
  }
}
