import {
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';

/*
 * FR-TRF-002 — one line. qty in uom_id (converted to the base unit).
 * batch_id / from_location_id optional (otherwise FEFO at issue).
 */
export class TransferLineDto {
  @IsUUID()
  item_id!: string;

  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  qty!: number;

  @IsUUID()
  uom_id!: string;

  @IsOptional()
  @IsUUID()
  batch_id?: string;

  @IsOptional()
  @IsUUID()
  from_location_id?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  notes?: string;
}
