import {
  IsBoolean,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';

import { ACCOUNTING_CLASSES } from '../../../accounting/accounting.constants';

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

  /*
   * Project decision: every item is batch-tracked. Kept for backward
   * compatibility; the value is ignored and always stored as true.
   */
  @IsOptional()
  @IsBoolean()
  requires_batch_tracking?: boolean;

  /*
   * Negative stock for this item (also needs the restaurant setting).
   */
  @IsOptional()
  @IsBoolean()
  allow_negative_stock?: boolean;

  @IsOptional()
  @IsIn(['fifo', 'weighted_average'])
  costing_method?: InventoryCostingMethod;

  /*
   * ACC-ENT — the stock / cost accounts of the item (default food).
   */
  @IsOptional()
  @IsIn([...ACCOUNTING_CLASSES])
  accounting_class?: (typeof ACCOUNTING_CLASSES)[number];
}
