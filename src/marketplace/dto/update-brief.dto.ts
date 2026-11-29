import { ApiPropertyOptional, OmitType, PartialType } from '@nestjs/swagger';
import { IsDateString, IsOptional } from 'class-validator';
import { CreateBriefDto } from './create-brief.dto';

/**
 * Edit a DRAFT brief. Only the fields sent are changed; everything else (including
 * fields the composer does not show) is kept. `brandId`, `status`, `duplicatedFromId`
 * and `replacedById` are not accepted: the global ValidationPipe rejects unknown keys.
 * Nullable fields (rates, category, objective, deadline, JSON terms) can be cleared with
 * `null`.
 */
export class UpdateBriefDraftDto extends PartialType(
  OmitType(CreateBriefDto, ['brandId'] as const),
) {
  @ApiPropertyOptional({
    description:
      'The draft updatedAt the client last saw. The save is refused if the draft changed since.',
  })
  @IsOptional()
  @IsDateString()
  expectedUpdatedAt?: string;
}
