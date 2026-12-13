import { Transform, Type } from 'class-transformer';

import {
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

/*
 * GET /inventory/items — search + filters + pagination.
 */
export class ListInventoryItemsQueryDto {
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

  /*
   * Matches SKU or name (case-insensitive, partial).
   */
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @MaxLength(200)
  search?: string;

  /*
   * active (default) | archived | all. Any other value is answered by
   * the service with 422 INVALID_STATUS (A10), so it is not rejected here.
   */
  @IsOptional()
  @IsString()
  @MaxLength(20)
  status?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;
}
