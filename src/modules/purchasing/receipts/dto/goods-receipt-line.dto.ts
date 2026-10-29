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
}
