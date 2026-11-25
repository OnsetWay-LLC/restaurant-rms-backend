import {
  IsDateString,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';

export class QrReportQueryDto {
  @IsUUID()
  branch_id!: string;

  /* YYYY-MM-DD, default 30 days ago */
  @IsOptional()
  @IsDateString()
  from?: string;

  /* YYYY-MM-DD, default today */
  @IsOptional()
  @IsDateString()
  to?: string;

  /* IANA zone used to cut days and hours, default Asia/Amman */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  tz?: string;
}
