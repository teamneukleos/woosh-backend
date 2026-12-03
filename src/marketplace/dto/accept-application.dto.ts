import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsInt, IsNumber, IsOptional, Max, Min } from 'class-validator';

/**
 * What the brand confirmed before accepting. When sent, accept only reserves funds if the
 * amount still matches; otherwise it refuses (409) and reserves nothing.
 */
export class AcceptApplicationDto {
  @ApiPropertyOptional({
    description:
      'Total the brand confirmed (creator compensation + Woosh platform fee), in major units.',
  })
  @IsOptional()
  @IsNumber({ allowNaN: false, allowInfinity: false, maxDecimalPlaces: 2 })
  @Min(0)
  expectedTotal?: number;

  @ApiPropertyOptional({
    description: 'Commission rate the brand confirmed, in basis points.',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(10_000)
  expectedCommissionRateBps?: number;
}
