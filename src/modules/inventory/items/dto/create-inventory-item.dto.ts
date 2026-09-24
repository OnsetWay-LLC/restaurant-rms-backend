import {
  IsBoolean,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';

import type { InventoryCostingMethod } from '../inventory-items.types';

export class CreateInventoryItemDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  sku!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  name!: string;

  @IsUUID()
  base_uom_id!: string;

  @IsOptional()
  @IsBoolean()
  requires_batch_tracking?: boolean;

  @IsOptional()
  @IsIn(['fifo', 'weighted_average'])
  costing_method?: InventoryCostingMethod;
}
