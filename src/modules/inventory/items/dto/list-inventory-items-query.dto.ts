import { Transform, Type } from 'class-transformer';

import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

import type { InventoryItemStatus } from '../inventory-items.types';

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

  @IsOptional()
  @IsIn(['active', 'archived'])
  status?: InventoryItemStatus;

  @IsOptional()
  @IsUUID()
  branch_id?: string;
}
