import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

/* FR-EIV-013: fixed categories of the rejection catalog */
export const REJECTION_CATEGORIES = [
  'data_error',
  'credential_error',
  'sequence_error',
  'schema_error',
  'duplicate',
  'rate_limit',
  'provider_outage',
  'unknown',
] as const;
export type RejectionCategory = (typeof REJECTION_CATEGORIES)[number];

export class UpdatePolicyDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(5)
  @Max(3600)
  backoff_base_seconds?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(5)
  @Max(86400)
  backoff_max_seconds?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  retention_years?: number;

  /* { "SA": 6 }; a null value removes the country override */
  @IsOptional()
  @IsObject()
  retention_by_country?: Record<string, number | null>;
}

export class ListReasonsQueryDto {
  @IsOptional()
  @Matches(/^[A-Z]{2}$/)
  country_code?: string;

  @IsOptional()
  @IsIn(REJECTION_CATEGORIES)
  category?: RejectionCategory;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  q?: string;
}

export class CreateReasonDto {
  @Matches(/^[A-Z]{2}$/)
  country_code!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(80)
  error_code!: string;

  @IsIn(REJECTION_CATEGORIES)
  category!: RejectionCategory;

  @IsString()
  @MinLength(3)
  @MaxLength(500)
  message_ar!: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  message_en?: string;

  @IsString()
  @MinLength(3)
  @MaxLength(500)
  suggested_action_ar!: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  suggested_action_en?: string;

  /* true: a technical failure that is worth an automatic retry (informational) */
  @IsOptional()
  @IsBoolean()
  is_retryable?: boolean;
}

export class UpdateReasonDto {
  @IsOptional()
  @IsIn(REJECTION_CATEGORIES)
  category?: RejectionCategory;

  @IsOptional()
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  message_ar?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  message_en?: string;

  @IsOptional()
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  suggested_action_ar?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  suggested_action_en?: string;

  @IsOptional()
  @IsBoolean()
  is_retryable?: boolean;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;
}

export class ArchiveListQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @Matches(/^[A-Z]{2}$/)
  country_code?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  from?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  to?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  offset?: number;
}

export class ArchiveExportQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @Matches(/^[A-Z]{2}$/)
  country_code?: string;

  /* accepted_at range, inclusive, required: an export always has a period */
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  from!: string;

  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  to!: string;

  @IsOptional()
  @IsIn(['csv', 'json'])
  format?: 'csv' | 'json';

  /* include the signed XML and the authority answer (json only) */
  @IsOptional()
  @IsIn(['true', 'false'])
  include_payloads?: 'true' | 'false';
}

export class RunArchiveDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1000)
  limit?: number;
}
