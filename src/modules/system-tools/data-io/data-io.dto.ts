import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

const toBoolean = ({ value }: { value: unknown }): unknown =>
  value === 'true' ? true : value === 'false' ? false : value;

export class EntitiesQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(30)
  module?: string;

  @IsOptional()
  @IsIn(['master', 'transaction'])
  kind?: string;

  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  include_inactive?: boolean;
}

export class SetEntityActiveDto {
  @Transform(toBoolean)
  @IsBoolean()
  is_active!: boolean;
}

/* multipart text fields next to the `file` part */
export class DataImportOptionsDto {
  @IsOptional()
  @IsString()
  @MaxLength(31)
  sheet?: string;

  /* insert_only: an existing key is an error; skip: leave it; upsert: update it */
  @IsOptional()
  @IsIn(['insert_only', 'skip', 'upsert'])
  on_duplicate?: 'insert_only' | 'skip' | 'upsert';

  /* default true: one bad row cancels the whole file */
  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  all_or_nothing?: boolean;
}

export class CreateExportJobDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(40)
  @IsString({ each: true })
  entity_keys!: string[];

  /* filters shared by every entity (from, to, branch_id ...); unknown ones are ignored by an entity */
  @IsOptional()
  @IsObject()
  filters?: Record<string, string>;

  @IsOptional()
  @IsIn(['xlsx', 'csv'])
  format?: 'xlsx' | 'csv';

  @IsOptional()
  @IsIn(['ar', 'en'])
  lang?: 'ar' | 'en';

  /* force the full-export path (reason + second approver) */
  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  full_export?: boolean;

  @IsOptional()
  @IsString()
  @MinLength(10)
  @MaxLength(500)
  reason?: string;

  /* the requester's own password, required for a full export */
  @IsOptional()
  @IsString()
  @MaxLength(200)
  password?: string;
}

export class DecideExportJobDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class ListJobsQueryDto {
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
  @IsString()
  @MaxLength(30)
  status?: string;

  /* import history only */
  @IsOptional()
  @IsString()
  @MaxLength(60)
  entity?: string;
}

export class TemplateFormatQueryDto {
  @IsOptional()
  @IsIn(['xlsx', 'csv'])
  format?: 'xlsx' | 'csv';
}

export class BackupScheduleDto {
  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  backup_enabled?: boolean;

  /* 6, 12 or 24 hours between scheduled backups */
  @IsOptional()
  @Type(() => Number)
  @IsIn([6, 12, 24])
  interval_hours?: 6 | 12 | 24;

  /* hour of the day of the first run (24 h interval: the daily hour) */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(23)
  backup_hour?: number;
}
