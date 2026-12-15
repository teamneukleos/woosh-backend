import { Controller, Get, Param, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { SupplyService } from './supply.service';

@ApiTags('supply')
@Controller('public/creators')
export class PublicCreatorsController {
  constructor(private readonly supply: SupplyService) {}

  @Get()
  @ApiOperation({
    summary: 'First creators for the public Hire page',
    description:
      'A shuffled sample of the public discovery list, capped at 10. No auth.',
  })
  preview(@Query('limit') limit?: string, @Query('category') category?: string) {
    const parsed = Number(limit);
    return this.supply.listPublicDiscovery(
      Number.isFinite(parsed) ? parsed : 10,
      category,
    );
  }

  @Get(':slug')
  @ApiOperation({
    summary: 'One public creator page',
    description: 'Looked up by Instagram, TikTok, or YouTube handle. No auth.',
  })
  one(@Param('slug') slug: string) {
    return this.supply.getPublicCreator(slug);
  }
}
