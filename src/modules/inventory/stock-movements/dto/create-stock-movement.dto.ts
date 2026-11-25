import {
  IsDateString,
  IsIn,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateIf,
} from 'class-validator';

import { CREATABLE_MOVEMENT_TYPES } from '../stock-movements.types';
import type { CreatableStockMovementType } from '../stock-movements.types';

/*
 * FR-INV-001 / FR-INV-005 — POST /inventory/movements
 *
 * Two shapes:
 * 1) Normal movement: item_id, warehouse_id, movement_type, qty, uom_id.
 * 2) Reversal (BR-INV-02): reversed_movement_id only. The reversing
 *    movement copies item/warehouse/type/unit from the original.
 */
/*
 * Fields of a normal movement are validated only when this is not a
 * reversal. Sending them together with reversed_movement_id is
 * rejected by the service (400).
 */
const isNormal = (dto: CreateStockMovementDto): boolean =>
  dto.reversed_movement_id === undefined;

export class CreateStockMovementDto {
  @IsOptional()
  @IsUUID()
  reversed_movement_id?: string;

  @ValidateIf(isNormal)
  @IsUUID()
  item_id?: string;

  /*
   * Optional for a branch that has only its store: send branch_id
   * instead and the movement goes to the store.
   */
  @IsOptional()
  @IsUUID()
  warehouse_id?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @ValidateIf(isNormal)
  @IsIn([...CREATABLE_MOVEMENT_TYPES])
  movement_type?: CreatableStockMovementType;

  /*
   * Zero is rejected by the service with 422 ZERO_QUANTITY_MOVEMENT.
   */
  @ValidateIf(isNormal)
  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  qty?: number;

  /*
   * FR-INV-005 — unit of the entered quantity.
   */
  @ValidateIf(isNormal)
  @IsUUID()
  uom_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  source_type?: string;

  @IsOptional()
  @IsUUID()
  source_ref_id?: string;

  /*
   * FR-INV-003 — batch data.
   * receive: batch_no + expiry_date required (a new batch is created).
   * adjustment (+): batch_id of an existing batch, or batch_no +
   *                 expiry_date for a new batch.
   * issue / waste / adjustment (-): optional batch_id; without it the
   *                 quantity is allocated by FEFO (FR-INV-004).
   */
  @IsOptional()
  @IsUUID()
  batch_id?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  batch_no?: string;

  @IsOptional()
  @IsDateString({ strict: true })
  expiry_date?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  supplier_batch_ref?: string;

  /*
   * Free-text note. Required when an issue overrides FEFO
   * (BR-INV-06).
   */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;

  /*
   * FR-INV-006 — price of ONE entered unit (e.g. one carton).
   * Required for receive; optional for a positive adjustment;
   * not allowed when stock leaves (the cost is calculated).
   */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  unit_cost?: number;

  /*
   * Phase 3d — receive only. The supplier's own payable account is the
   * credit side of the receipt's journal entry. Without a supplier the
   * receipt is treated as opening stock (credit opening_balances).
   */
  @IsOptional()
  @IsUUID()
  supplier_id?: string;

  /*
   * WHS — shelf. Stock in: required unless the item has a default shelf
   * in this warehouse. Stock out: optional (FEFO over every shelf).
   */
  @IsOptional()
  @IsUUID()
  location_id?: string;
}
