import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { CreateProspectDto } from '../../creator/dto/create-prospect.dto';
import { OUTREACH_CHANNELS, type OutreachChannel } from '../outreach';

export class VerifyOrganisationDto {
  @ApiProperty({ example: true })
  @IsBoolean()
  verified!: boolean;
}

export class SetAdminDto {
  @ApiProperty({ example: true })
  @IsBoolean()
  isAdmin!: boolean;
}

export class SeedProspectsDto {
  @ApiProperty({ type: [CreateProspectDto] })
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => CreateProspectDto)
  rows!: CreateProspectDto[];
}

export class UpdateInviteOutreachDto {
  @ApiProperty({
    example: true,
    description:
      'true once an admin has actually contacted the creator; false undoes that.',
  })
  @IsBoolean()
  contacted!: boolean;

  @ApiPropertyOptional({
    enum: OUTREACH_CHANNELS,
    description: 'Required when contacted is true.',
  })
  @ValidateIf((body: UpdateInviteOutreachDto) => body.contacted === true)
  @IsIn(OUTREACH_CHANNELS)
  channel?: OutreachChannel;

  @ApiPropertyOptional({
    description: 'Internal ops note, e.g. which Woosh account sent the DM.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}
