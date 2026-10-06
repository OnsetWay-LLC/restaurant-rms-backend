import {
  IsDateString,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';

/*
 * One voucher line. qty in uom_id (> 0; the direction gives the sign).
 * - Out: location_id / batch_id optional (FEFO otherwise).
 * - In purchase / opening: batch_no + expiry_date + unit_cost required
 *   (a new batch); location_id required unless the item has a default
 *   shelf in the warehouse.
 * - In adjustment: batch_id (existing) or batch_no + expiry_date (new);
 *   unit_cost optional (average otherwise).
 */
export class VoucherLineDto {
  @IsUUID()
  item_id!: string;

  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  qty!: number;

  @IsUUID()
  uom_id!: string;

  @IsOptional()
  @IsUUID()
  location_id?: string;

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
  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  unit_cost?: number;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}
