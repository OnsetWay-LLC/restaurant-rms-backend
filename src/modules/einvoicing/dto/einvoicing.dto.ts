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

import {
  DOCUMENT_KINDS,
  DOCUMENT_STATUSES,
  ENVIRONMENTS,
  SOURCE_TYPES,
} from '../einvoicing.constants';
import type {
  DocumentKind,
  DocumentStatus,
  Environment,
  SourceType,
} from '../einvoicing.constants';

export class UpdateCountrySettingsDto {
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @IsOptional()
  @IsIn(ENVIRONMENTS)
  environment?: Environment;

  /* secret fields of the adapter; omitted keys keep their stored value */
  @IsOptional()
  @IsObject()
  credentials?: Record<string, string>;

  /* shallow merge into the stored config; a null value removes the key */
  @IsOptional()
  @IsObject()
  config?: Record<string, unknown>;
}

export class ListDocumentsQueryDto {
  @IsOptional()
  @IsIn(DOCUMENT_STATUSES)
  status?: DocumentStatus;

  @IsOptional()
  @Matches(/^[A-Z]{2}$/)
  country_code?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsIn(SOURCE_TYPES)
  source_type?: SourceType;

  @IsOptional()
  @IsUUID()
  source_id?: string;

  @IsOptional()
  @IsIn(DOCUMENT_KINDS)
  document_kind?: DocumentKind;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  local_number?: string;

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

export class SubmitForDto {
  @IsIn(SOURCE_TYPES)
  source_type!: SourceType;

  @IsUUID()
  source_id!: string;
}

export class QrQueryDto {
  @IsIn(SOURCE_TYPES)
  source_type!: SourceType;

  @IsUUID()
  source_id!: string;
}

export class CancelDocumentDto {
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  reason!: string;
}

export class SummaryQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  from?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  to?: string;
}
