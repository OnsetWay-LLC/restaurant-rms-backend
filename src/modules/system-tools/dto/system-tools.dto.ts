import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

const toBoolean = ({ value }: { value: unknown }): unknown =>
  value === 'true' ? true : value === 'false' ? false : value;

export const BACKUP_KINDS = ['manual', 'scheduled', 'pre_restore'] as const;
export const BACKUP_STATUSES = ['running', 'completed', 'failed'] as const;

export class CreateBackupDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  note?: string;

  /* encrypt this backup at rest (default: the backup_encrypt setting) */
  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  encrypt?: boolean;
}

export class ListBackupsQueryDto {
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
  @IsIn([...BACKUP_KINDS])
  kind?: (typeof BACKUP_KINDS)[number];

  @IsOptional()
  @IsIn([...BACKUP_STATUSES])
  status?: (typeof BACKUP_STATUSES)[number];
}

export class RestoreBackupDto {
  /* must be exactly RESTORE */
  @IsString()
  @MaxLength(20)
  confirm_phrase!: string;

  /* the owner's own password, checked again */
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  password!: string;

  /* required when restore_requires_approval is on (second-person approval) */
  @IsOptional()
  @IsUUID()
  approval_request_id?: string;
}

export class CreateRestoreRequestDto {
  @IsString()
  @MinLength(5)
  @MaxLength(500)
  reason!: string;
}

export class DecideRestoreRequestDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class ListRestoreRequestsQueryDto {
  @IsOptional()
  @IsIn(['pending', 'approved', 'rejected', 'executed', 'cancelled'])
  status?: string;
}

export class UpdateBackupSettingsDto {
  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  backup_enabled?: boolean;

  /* hour of the day (server local time) when the nightly backup runs */
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(23)
  backup_hour?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(3650)
  retention_days?: number;

  /* encrypt every new backup (needs BACKUP_ENCRYPTION_KEY on the server) */
  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  backup_encrypt?: boolean;

  /* a restore needs the approval of a second person */
  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  restore_requires_approval?: boolean;
}

export class AuditEventsQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;

  /* prefix match, e.g. "backup." or "export.download" */
  @IsOptional()
  @IsString()
  @MaxLength(60)
  action?: string;

  @IsOptional()
  @IsUUID()
  actor_user_id?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'from must be YYYY-MM-DD' })
  from?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'to must be YYYY-MM-DD' })
  to?: string;
}
