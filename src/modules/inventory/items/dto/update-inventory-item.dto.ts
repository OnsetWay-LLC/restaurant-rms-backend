import {
  IsBoolean,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';

import type { InventoryItemStatus } from '../inventory-items.types';

/*
 * PATCH /inventory/items/:id
 *
 * base_uom_id  -> PUT /units-of-measure/items/:itemId/base-unit
 * costing_method / requires_batch_tracking are not editable here:
 * changing them after stock exists would corrupt costing / batches.
 */
export class UpdateInventoryItemDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  sku?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  name?: string;

  @IsOptional()
  @IsIn(['active', 'archived'])
  status?: InventoryItemStatus;

  @IsOptional()
  @IsBoolean()
  allow_negative_stock?: boolean;
}
