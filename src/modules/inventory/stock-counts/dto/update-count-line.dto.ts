import { IsNumber } from 'class-validator';

/*
 * FR-INV-007 — counted quantity in the item BASE unit.
 * Negative → 422 INVALID_COUNTED_QTY (checked in the service so the
 * SRS code is returned).
 */
export class UpdateCountLineDto {
  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  counted_qty!: number;
}
