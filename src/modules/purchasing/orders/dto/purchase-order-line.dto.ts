import {
  IsBoolean,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';

/*
 * A line of a purchase order. unit_price is the price of ONE ordered
 * unit WITHOUT tax; the tax is added from the tax group.
 */
export class PurchaseOrderLineDto {
  /*
   * X4: send `barcode` instead of item_id / uom_id. The service fills
   * item_id / uom_id from the purchasing barcode before validation, so
   * downstream code always sees both (typed as required).
   */
  @IsOptional()
  @IsString()
  @MaxLength(60)
  barcode?: string;

  @ValidateIf((line: PurchaseOrderLineDto) => !line.barcode)
  @IsUUID()
  item_id!: string;

  @ValidateIf((line: PurchaseOrderLineDto) => !line.barcode)
  @IsUUID()
  uom_id!: string;

  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0.0001)
  qty!: number;

  /* optional: left out, it takes the supplier's agreed price (BR-PUR-01) */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0)
  unit_price?: number;

  /*
   * required on the submitted order: use the exempt group when there is
   * no tax. Left out, it takes the agreed tax group of the supplier item.
   */
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(40)
  tax_group_code?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;

  /* FR-PUR-002: confirm the use of an expired agreed price */
  @IsOptional()
  @IsBoolean()
  confirm_expired_price?: boolean;
}
