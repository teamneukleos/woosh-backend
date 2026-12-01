import { ApiProperty } from '@nestjs/swagger';
import { IsNumber, Max, Min } from 'class-validator';

export class UpdateCommissionRateDto {
  @ApiProperty({
    description:
      'Global Woosh commission, charged to the brand on top of the creator compensation. Percent, 0–100, up to two decimal places. Applies to hires accepted after the change only.',
    minimum: 0,
    maximum: 100,
    example: 0,
  })
  @IsNumber({ allowNaN: false, allowInfinity: false, maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  ratePercent!: number;
}
