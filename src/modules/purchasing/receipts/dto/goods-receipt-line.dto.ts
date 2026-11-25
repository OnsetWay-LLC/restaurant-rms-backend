import {
  IsDateString,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

/*
 * One receipt line. Linked to an order line: item, unit and the price /
 * tax group default from it. Free receipt: item_id, uom_id and
 * unit_cost are required.
 */
export class GoodsReceiptLineDto {
  /* X4: a purchasing barcode instead of item_id / uom_id (resolved by the service) */
  @IsOptional()
  @IsString()
  @MaxLength(60)
  barcode?: string;

  @IsOptional()
  @IsUUID()
  order_line_id?: string;

  @IsOptional()
  @IsUUID()
  item_id?: string;

  @IsOptional()
  @IsUUID()
  uom_id?: string;

  /* accepted quantity (goes to stock) */
  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0)
  @Max(999999999999)
  qty_received!: number;

  /* refused quantity (recorded, not stocked) */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0)
  @Max(999999999999)
  qty_rejected?: number;

  /* price of ONE entered unit, without tax */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0)
  unit_cost?: number;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  tax_group_code?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  batch_no?: string;

  @IsOptional()
  @IsDateString({ strict: true })
  expiry_date?: string;

  @IsOptional()
  @IsUUID()
  location_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reject_reason?: string;

  /* FR-PUR-009 — required when qty_rejected > 0 (see GET /purchasing/reject-reasons) */
  @IsOptional()
  @IsString()
  @MaxLength(40)
  reject_reason_code?: string;

  /*
   * N1_PAY: weighed delivery - the reading from GET devices/scales/:id/weigh.
   * accepted + rejected must match the weighed net (item tolerance) and the
   * line unit must be a weight unit. Items marked require_scale need it.
   */
  @IsOptional()
  @IsUUID()
  scale_reading_id?: string;
}
