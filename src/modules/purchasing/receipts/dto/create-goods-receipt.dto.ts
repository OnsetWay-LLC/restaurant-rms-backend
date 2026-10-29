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
 * POST /purchasing/goods-receipts
 * With order_id: supplier (and warehouse, unless sent) come from the
 * order and every line must name its order_line_id.
 */
export class CreateGoodsReceiptDto {
  @IsOptional()
  @IsUUID()
  order_id?: string;

  @IsOptional()
  @IsUUID()
  supplier_id?: string;

  @IsOptional()
  @IsUUID()
  warehouse_id?: string;

  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'receipt_date must be YYYY-MM-DD',
  })
  receipt_date!: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  delivery_note_no?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;

  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => GoodsReceiptLineDto)
  lines!: GoodsReceiptLineDto[];
}
