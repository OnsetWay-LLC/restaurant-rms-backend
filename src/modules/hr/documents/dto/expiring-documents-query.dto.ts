import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsInt,
  IsOptional,
  IsUUID,
  Max,
  Min,
} from 'class-validator';

/*
 * FR-HRM-002 — GET /hr/documents/expiring
 */
export class ExpiringDocumentsQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(365)
  within_days?: number;

  /*
   * Also return documents that already expired (default true).
   */
  @IsOptional()
  @Transform(({ value }) => !(value === false || value === 'false'))
  @IsBoolean()
  include_expired?: boolean;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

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
}
