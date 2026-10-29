import {
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
} from 'class-validator';

/*
 * POST /purchasing/goods-receipts/from-order/:orderId — a draft receipt
 * pre-filled with the quantities still open on the order.
 */
export class ReceiptFromOrderDto {
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'receipt_date must be YYYY-MM-DD',
  })
  receipt_date?: string;

  @IsOptional()
  @IsUUID()
  warehouse_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  delivery_note_no?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}
