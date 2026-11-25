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
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

import { OUTPUT_FORMATS } from '../output/output.types';
import type { OutputFormat } from '../output/output.types';

import { PrintDocumentDto, REPORT_GROUPS } from './report-engine.dto';

const toBoolean = ({ value }: { value: unknown }): unknown =>
  value === 'true' ? true : value === 'false' ? false : value;

const IDENT = /^[a-z_][a-z0-9_]{0,62}$/;
const COLUMN_KEY = /^[A-Za-z0-9_.]{1,63}$/;
const PRINT_TYPES = [
  'text',
  'integer',
  'number',
  'money',
  'percent',
  'date',
  'datetime',
] as const;

export class OutputFormatQueryDto {
  @IsIn(OUTPUT_FORMATS)
  format!: OutputFormat;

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

  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  allow_html_fallback?: boolean;
}

/* POST /reports/output/report/:code */
export class OutputRunBodyDto {
  @IsIn(OUTPUT_FORMATS)
  format!: OutputFormat;

  @IsOptional()
  @IsObject()
  params?: Record<string, unknown>;

  @IsOptional()
  @IsIn(['ar', 'en'])
  lang?: 'ar' | 'en';

  @IsOptional()
  @IsIn(['portrait', 'landscape'])
  orientation?: 'portrait' | 'landscape';

  @IsOptional()
  @IsBoolean()
  autoprint?: boolean;

  @IsOptional()
  @IsBoolean()
  allow_html_fallback?: boolean;
}

/* POST /reports/output/document : any list the screen shows, in any format */
export class OutputDocumentDto extends PrintDocumentDto {
  @IsIn(OUTPUT_FORMATS)
  format!: OutputFormat;

  @IsOptional()
  @IsBoolean()
  allow_html_fallback?: boolean;
}

export class OutputSettingsDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(5)
  @IsIn(OUTPUT_FORMATS, { each: true })
  enabled_formats!: OutputFormat[];

  @IsOptional()
  @IsBoolean()
  pdf_html_fallback?: boolean;
}

/* ------------------------- custom report definitions ------------------- */

export class CustomColumnDto {
  @IsString()
  @Matches(COLUMN_KEY)
  key!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(120)
  label!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(120)
  label_ar!: string;

  @IsOptional()
  @IsIn(PRINT_TYPES)
  type?: (typeof PRINT_TYPES)[number];

  @IsOptional()
  @IsIn(['start', 'center', 'end'])
  align?: 'start' | 'center' | 'end';
}

export class CustomFilterDto {
  @IsString()
  @Matches(/^[a-z_][a-z0-9_]{0,40}$/)
  name!: string;

  /* view column the filter applies to */
  @IsString()
  @Matches(IDENT)
  column!: string;

  @IsIn(['string', 'uuid', 'date', 'number', 'boolean', 'enum'])
  type!: 'string' | 'uuid' | 'date' | 'number' | 'boolean' | 'enum';

  @IsIn(['eq', 'gte', 'lte', 'like', 'in'])
  op!: 'eq' | 'gte' | 'lte' | 'like' | 'in';

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  values?: string[];

  @IsString()
  @MaxLength(120)
  label!: string;

  @IsString()
  @MaxLength(120)
  label_ar!: string;

  @IsOptional()
  @IsBoolean()
  required?: boolean;
}

export class CustomReportDto {
  @IsString()
  @Matches(/^[a-z0-9][a-z0-9._-]{1,79}$/)
  code!: string;

  @IsIn(REPORT_GROUPS)
  group_key!: (typeof REPORT_GROUPS)[number];

  @IsOptional()
  @IsString()
  @Matches(/^[a-z0-9_-]{1,40}$/)
  module?: string;

  @IsString()
  @MinLength(1)
  @MaxLength(200)
  title!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(200)
  title_ar!: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description_ar?: string;

  /* an existing permission code; the viewer must hold it */
  @IsString()
  @MaxLength(100)
  permission!: string;

  @IsOptional()
  @IsIn(['any', 'tenant'])
  scope?: 'any' | 'tenant';

  @IsIn(['export', 'view'])
  source_type!: 'export' | 'view';

  /* an export key (see GET /exports) or a database view named rpt_v_* */
  @IsString()
  @MaxLength(100)
  source_key!: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(60)
  @ValidateNested({ each: true })
  @Type(() => CustomColumnDto)
  columns?: CustomColumnDto[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(15)
  @ValidateNested({ each: true })
  @Type(() => CustomFilterDto)
  filters?: CustomFilterDto[];

  /* keys of money / number columns that get a totals row */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(30)
  @IsString({ each: true })
  totals?: string[];

  @IsOptional()
  @IsString()
  @Matches(IDENT)
  date_column?: string;

  @IsOptional()
  @IsString()
  @Matches(IDENT)
  branch_column?: string;

  @IsOptional()
  @IsString()
  @Matches(IDENT)
  order_by?: string;

  @IsOptional()
  @IsIn(['portrait', 'landscape'])
  orientation?: 'portrait' | 'landscape';

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(100000)
  sort_order?: number;

  /* where the owner's screenshot / requirement came from */
  @IsOptional()
  @IsString()
  @MaxLength(300)
  source_note?: string;
}

export class ListCustomQueryDto {
  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  include_inactive?: boolean;
}

export class OutputCatalogQueryDto {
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

/* POST /reports/output/custom/validate */
export class CustomPreviewDto {
  @IsObject()
  @ValidateNested()
  @Type(() => CustomReportDto)
  definition!: CustomReportDto;

  /* filter values to run the preview with */
  @IsOptional()
  @IsObject()
  params?: Record<string, unknown>;
}
