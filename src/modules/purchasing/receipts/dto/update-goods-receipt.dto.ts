import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsArray,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  ValidateNested,
} from 'class-validator';

import { GoodsReceiptLineDto } from './goods-receipt-line.dto';

/*
 * PATCH /purchasing/goods-receipts/:id (draft only). `lines`, when
 * sent, replaces all the lines. The order and supplier cannot change.
 */
export class UpdateGoodsReceiptDto {
  @IsOptional()
  @IsUUID()
  warehouse_id?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'receipt_date must be YYYY-MM-DD',
  })
  receipt_date?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  delivery_note_no?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => GoodsReceiptLineDto)
  lines?: GoodsReceiptLineDto[];
}
