import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateNested,
} from 'class-validator';

export class TransferReturnLineDto {
  @IsUUID()
  line_id!: string;

  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  qty!: number;

  /*
   * Source shelf; default: the line's shelf, else the item's default.
   */
  @IsOptional()
  @IsUUID()
  to_location_id?: string;
}

/*
 * FR-TRF-012 — POST /transfers/requests/:id/returns.
 */
export class TransferReturnDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => TransferReturnLineDto)
  lines!: TransferReturnLineDto[];

  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason!: string;
}
