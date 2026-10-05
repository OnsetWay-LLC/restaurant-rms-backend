import {
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateIf,
} from 'class-validator';

/*
 * WHS — POST /inventory/relocations: move stock between two shelves of
 * the same warehouse. No accounting effect (same warehouse, same cost).
 */
export class CreateRelocationDto {
  @IsUUID()
  item_id!: string;

  @IsUUID()
  warehouse_id!: string;

  /*
   * null → stock from before shelves ("unassigned").
   */
  @ValidateIf((dto: CreateRelocationDto) => dto.from_location_id !== null)
  @IsUUID()
  from_location_id!: string | null;

  @IsUUID()
  to_location_id!: string;

  /*
   * Optional: move one batch only; otherwise FEFO on the source shelf.
   */
  @IsOptional()
  @IsUUID()
  batch_id?: string;

  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  qty!: number;

  @IsUUID()
  uom_id!: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason?: string;
}
