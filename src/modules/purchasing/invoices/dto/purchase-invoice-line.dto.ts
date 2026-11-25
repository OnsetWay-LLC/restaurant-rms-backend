import {
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

/*
 * One invoice line. Goods: receipt_line_id (item, unit and order link
 * come from the receipt line). Services / expenses: expense_account_id
 * + description. unit_price is WITHOUT tax.
 */
export class PurchaseInvoiceLineDto {
  @IsOptional()
  @IsUUID()
  receipt_line_id?: string;

  @IsOptional()
  @IsUUID()
  expense_account_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  description?: string;

  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0.0001)
  @Max(999999999999)
  qty!: number;

  /*
   * Free goods on top of qty (goods lines only): received = qty + free_qty.
   * Tax is on qty only; the cost per unit is the paid value / all units.
   */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0)
  @Max(999999999999)
  free_qty?: number;

  /* default for a goods line: the receipt cost */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0)
  unit_price?: number;

  /* default for a goods line: the tax group of the receipt line */
  @IsOptional()
  @IsString()
  @MaxLength(40)
  tax_group_code?: string;
}
