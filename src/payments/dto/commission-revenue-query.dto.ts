import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, Matches, Max, Min } from 'class-validator';

export const COMMISSION_STATUSES = [
  'PENDING',
  'SUCCEEDED',
  'REVERSED',
] as const;
export type CommissionStatus = (typeof COMMISSION_STATUSES)[number];

const DAY = /^\d{4}-\d{2}-\d{2}$/;

export class CommissionRevenueQueryDto {
  @ApiPropertyOptional({
    description:
      'First day (YYYY-MM-DD, Lagos time) the commission was charged, i.e. the hire was accepted.',
  })
  @IsOptional()
  @Matches(DAY, { message: 'from must be a date (YYYY-MM-DD).' })
  from?: string;

  @ApiPropertyOptional({
    description: 'Last day (YYYY-MM-DD, Lagos time, inclusive).',
  })
  @IsOptional()
  @Matches(DAY, { message: 'to must be a date (YYYY-MM-DD).' })
  to?: string;

  @ApiPropertyOptional({
    enum: COMMISSION_STATUSES,
    description:
      'Transaction history only: PENDING (not yet earned), SUCCEEDED (earned) or REVERSED (refunded to the brand). Totals always cover every status.',
  })
  @IsOptional()
  @IsIn(COMMISSION_STATUSES)
  status?: CommissionStatus;

  @ApiPropertyOptional({ minimum: 1, default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(10_000)
  page?: number;
}
