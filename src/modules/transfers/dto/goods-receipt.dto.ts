import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateNested,
} from 'class-validator';

import { REJECTION_REASONS } from '../transfers.types';
import type { RejectionReason } from '../transfers.types';

export class GoodsReceiptLineDto {
  @IsUUID()
  line_id!: string;

  /*
   * Base unit.
   */
  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  received_qty!: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  rejected_qty?: number;

  @IsOptional()
  @IsIn([...REJECTION_REASONS])
  rejection_reason?: RejectionReason;

  /*
   * Destination shelf; default: the item's default shelf there.
   */
  @IsOptional()
  @IsUUID()
  to_location_id?: string;
}

/*
 * FR-TRF-010 / 011 — POST /transfers/requests/:id/goods-receipt.
 */
export class GoodsReceiptDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => GoodsReceiptLineDto)
  lines!: GoodsReceiptLineDto[];

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  notes?: string;
}
