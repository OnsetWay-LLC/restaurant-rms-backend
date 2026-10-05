import { IsNumber, IsOptional, IsUUID, ValidateIf } from 'class-validator';

/*
 * FR-INV-009 — PUT /inventory/items/:id/reorder-policy.
 * reorder_level: null → stop monitoring the item.
 * Values are in reorder_uom_id (default: the item base unit).
 * Sign/zero checks are done in the service (422 INVALID_REORDER_LEVEL).
 */
export class UpdateReorderPolicyDto {
  @ValidateIf((dto: UpdateReorderPolicyDto) => dto.reorder_level !== null)
  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  reorder_level!: number | null;

  @IsOptional()
  @ValidateIf((dto: UpdateReorderPolicyDto) => dto.reorder_qty !== null)
  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  reorder_qty?: number | null;

  @IsOptional()
  @IsUUID()
  reorder_uom_id?: string;
}
