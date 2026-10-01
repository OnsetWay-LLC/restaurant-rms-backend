import { IsIn } from 'class-validator';

import type { InventoryCostingMethod } from '../inventory-items.types';

/*
 * FR-INV-006 — PATCH /inventory/items/:id/costing-method
 * Applies to future movements only (BR-INV-08).
 */
export class UpdateCostingMethodDto {
  @IsIn(['fifo', 'weighted_average'])
  costing_method!: InventoryCostingMethod;
}
