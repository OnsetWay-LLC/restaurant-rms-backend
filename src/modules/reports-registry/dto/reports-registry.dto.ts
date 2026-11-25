import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

export class UpdateReportTemplateDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  org_name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  org_name_ar?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  legal_name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  tax_number?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  address?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  phone?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  header_note?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  footer_text?: string;

  @IsOptional()
  @IsString()
  @MinLength(3)
  @MaxLength(300)
  certification_phrase?: string;

  @IsOptional()
  @IsString()
  @MinLength(3)
  @MaxLength(300)
  certification_phrase_ar?: string;

  /* e.g. https://app.example.com (no trailing slash); used in the QR payload */
  @IsOptional()
  @IsString()
  @Matches(/^https?:\/\/[^\s/]+(:\d+)?(\/[^\s]*)?$/, {
    message: 'verify_base_url must be an http(s) URL',
  })
  @MaxLength(300)
  verify_base_url?: string;
}

export class ListIssuedReportsQueryDto {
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
  @MaxLength(80)
  report_key?: string;

  @IsOptional()
  @IsIn(['valid', 'revoked'])
  status?: 'valid' | 'revoked';

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'from must be YYYY-MM-DD' })
  from?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'to must be YYYY-MM-DD' })
  to?: string;
}

export class RevokeIssuedReportDto {
  @IsString()
  @MinLength(5)
  @MaxLength(300)
  reason!: string;
}

export class VerifyQueryDto {
  /* optional: the hash printed on the document (full or the first 16 characters) */
  @IsOptional()
  @IsString()
  @Matches(/^[0-9a-fA-F]{16,64}$/, {
    message: 'h must be 16 to 64 hex characters',
  })
  h?: string;
}
