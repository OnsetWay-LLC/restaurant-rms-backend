import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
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
} from 'class-validator';

export const BRANCH_EXPORT_FORMATS = ['xlsx', 'csv', 'dat'] as const;
export type BranchExportFormat = (typeof BRANCH_EXPORT_FORMATS)[number];

export const BRANCH_EXPORT_STATUSES = [
  'queued',
  'running',
  'completed',
  'failed',
  'expired',
] as const;

export class CreateBranchExportDto {
  @IsUUID()
  branch_id!: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(3)
  @ArrayUnique()
  @IsIn(BRANCH_EXPORT_FORMATS, { each: true })
  formats!: BranchExportFormat[];

  /* default true: archived / deleted rows are part of the copy */
  @IsOptional()
  @IsBoolean()
  include_archived?: boolean;

  /* default true: rows outside the branch that exported rows point to (users, items, ...) */
  @IsOptional()
  @IsBoolean()
  include_reference_rows?: boolean;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'date_from must be YYYY-MM-DD.' })
  date_from?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'date_to must be YYYY-MM-DD.' })
  date_to?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  note?: string;
}

export class ListBranchExportsQueryDto {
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
  @IsIn(BRANCH_EXPORT_STATUSES)
  status?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;
}

export class DownloadBranchExportQueryDto {
  @IsOptional()
  @IsIn(BRANCH_EXPORT_FORMATS)
  format?: BranchExportFormat;
}
