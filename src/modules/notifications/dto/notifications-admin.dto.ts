import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

/*
 * NTF N-5 — PUT /notifications/settings (every field optional; 0 turns
 * that reminder off).
 */
export class UpdateNtfSettingsDto {
  @IsOptional()
  @IsBoolean()
  scheduler_enabled?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(23)
  daily_run_hour?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(720)
  shift_reminder_minutes?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(720)
  absent_after_minutes?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1440)
  missing_checkout_minutes?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(365)
  document_expiry_days?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(365)
  contract_ending_days?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(365)
  probation_ending_days?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(60)
  period_closing_days?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(720)
  overdue_approval_hours?: number;

  @IsOptional()
  @IsInt()
  @Min(7)
  @Max(3650)
  retention_read_days?: number;

  @IsOptional()
  @IsInt()
  @Min(30)
  @Max(3650)
  retention_all_days?: number;
}

export class CreateAnnouncementDto {
  @IsString()
  @MinLength(1)
  @MaxLength(150)
  title!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(2000)
  body!: string;

  @IsIn(['all', 'branches', 'roles'])
  audience_type!: 'all' | 'branches' | 'roles';

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @ArrayUnique()
  @IsUUID('all', { each: true })
  branch_ids?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ArrayUnique()
  @IsUUID('all', { each: true })
  role_ids?: string[];
}

export class ListAnnouncementsQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @IsOptional()
  @IsIn(['true', 'false'])
  include_withdrawn?: 'true' | 'false';
}
