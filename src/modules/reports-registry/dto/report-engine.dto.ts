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
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

const toBoolean = ({ value }: { value: unknown }): unknown =>
  value === 'true' ? true : value === 'false' ? false : value;

export const REPORT_GROUPS = [
  'sales',
  'inventory',
  'finance',
  'hr',
  'kitchen',
  'purchasing',
  'security',
  'system',
] as const;

/* ------------------------------ letterhead ------------------------------ */

export class UpdateBrandingDto {
  /* null / missing = the company letterhead; a branch id = overrides for that branch */
  @IsOptional()
  @IsUUID()
  branch_id?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  org_name?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  org_name_ar?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  address?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  address_ar?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  phone?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(150)
  email?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  tax_number?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  footer_note?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  copyright_text?: string | null;

  @IsOptional()
  @Matches(/^#[0-9A-Fa-f]{6}([0-9A-Fa-f]{2})?$/, {
    message: 'accent_color must be like #111111',
  })
  accent_color?: string;

  @IsOptional()
  @IsIn(['A4', 'A5', 'Letter'])
  paper_size?: 'A4' | 'A5' | 'Letter';

  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  show_printed_by?: boolean;

  /* remove the profile logo (the published menu logo is used again) */
  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  clear_logo?: boolean;
}

export class LogoUploadDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;
}

/* --------------------------- generic print body -------------------------- */

export class PrintColumnDto {
  @IsString()
  @MinLength(1)
  @MaxLength(60)
  key!: string;

  @IsString()
  @MaxLength(120)
  label!: string;

  @IsOptional()
  @IsIn(['text', 'integer', 'number', 'money', 'percent', 'date', 'datetime'])
  type?:
    'text' | 'integer' | 'number' | 'money' | 'percent' | 'date' | 'datetime';

  @IsOptional()
  @IsIn(['start', 'center', 'end'])
  align?: 'start' | 'center' | 'end';
}

export class PrintFilterDto {
  @IsString()
  @MaxLength(80)
  label!: string;

  @IsString()
  @MaxLength(200)
  value!: string;
}

/*
 * POST /reports/print: any screen can print what it shows. The server only
 * lays out the data it is given (letterhead, table, totals, footer); the
 * numbers are the caller's. Certified (stamped) prints are made only from
 * the server's own data: GET /reports/print/export/:key?certify=true.
 */
export class PrintDocumentDto {
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  title!: string;

  @IsOptional()
  @IsString()
  @MaxLength(600)
  description?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => PrintFilterDto)
  filters?: PrintFilterDto[];

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(40)
  @ValidateNested({ each: true })
  @Type(() => PrintColumnDto)
  columns!: PrintColumnDto[];

  @IsArray()
  @ArrayMaxSize(5000)
  @IsObject({ each: true })
  rows!: Record<string, string | number | boolean | null>[];

  @IsOptional()
  @IsObject()
  totals?: Record<string, string | number | boolean | null>;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  totals_label?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  note?: string;

  @IsOptional()
  @IsIn(['ar', 'en'])
  lang?: 'ar' | 'en';

  @IsOptional()
  @IsIn(['portrait', 'landscape'])
  orientation?: 'portrait' | 'landscape';

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  /* what the page is called in the print record (e.g. 'inventory.balances') */
  @IsOptional()
  @IsString()
  @MaxLength(80)
  report_code?: string;

  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  autoprint?: boolean;
}

export class PrintQueryDto {
  @IsOptional()
  @IsIn(['ar', 'en'])
  lang?: 'ar' | 'en';

  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  autoprint?: boolean;

  @IsOptional()
  @IsIn(['portrait', 'landscape'])
  orientation?: 'portrait' | 'landscape';

  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  certify?: boolean;

  @IsOptional()
  @IsUUID()
  branch_id?: string;
}

/* ------------------------------ catalog / runs --------------------------- */

export class CatalogQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(80)
  search?: string;

  @IsOptional()
  @IsIn(REPORT_GROUPS)
  group?: (typeof REPORT_GROUPS)[number];

  @IsOptional()
  @IsString()
  @MaxLength(30)
  module?: string;
}

export class RunReportDto {
  /* free-form parameters; every name is checked against the report definition (INVALID_FILTER) */
  @IsOptional()
  @IsObject()
  params?: Record<string, unknown>;

  /* force the mode; default: the server decides from the period and the report */
  @IsOptional()
  @IsIn(['auto', 'sync', 'async'])
  mode?: 'auto' | 'sync' | 'async';

  /* print only: language and orientation of the page, open the print dialog */
  @IsOptional()
  @IsIn(['ar', 'en'])
  lang?: 'ar' | 'en';

  @IsOptional()
  @IsIn(['portrait', 'landscape'])
  orientation?: 'portrait' | 'landscape';

  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  autoprint?: boolean;
}

export class ListRunsQueryDto {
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
  report_code?: string;

  @IsOptional()
  @IsIn(['queued', 'running', 'completed', 'failed', 'cancelled'])
  status?: string;
}

export class RunResultQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(2000)
  limit?: number;
}

export class ListExportsQueryDto {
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
  @IsIn(['report_print', 'report_run', 'export_print', 'role_matrix', 'adhoc'])
  kind?: string;
}

export class RoleMatrixQueryDto {
  @IsOptional()
  @IsIn(['xlsx', 'csv', 'html'])
  format?: 'xlsx' | 'csv' | 'html';

  @IsOptional()
  @IsIn(['ar', 'en'])
  lang?: 'ar' | 'en';

  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  autoprint?: boolean;
}

export class RunPrintBodyDto {
  @IsOptional()
  @IsIn(['ar', 'en'])
  lang?: 'ar' | 'en';

  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  autoprint?: boolean;
}
