import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsArray,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

import { PurchaseInvoiceLineDto } from './purchase-invoice-line.dto';

/*
 * POST /purchasing/invoices
 */
export class CreatePurchaseInvoiceDto {
  @IsUUID()
  supplier_id!: string;

  /* the number printed on the supplier's invoice */
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  supplier_invoice_no!: string;

  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'invoice_date must be YYYY-MM-DD',
  })
  invoice_date!: string;

  /* default: invoice date + the order / supplier payment terms */
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'due_date must be YYYY-MM-DD' })
  due_date?: string;

  @IsOptional()
  @IsUUID()
  order_id?: string;

  /* the book / branch; default: the branch of the receipts, else the mother */
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;

  /* FR-PUR-010 — the grand total printed on the supplier's invoice (checked against the lines) */
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0)
  declared_total?: number;

  /*
   * BR-PUR-13 — the invoice currency (3 letters). Left out or equal to the
   * book currency: no conversion. Prices of service lines and
   * declared_total are then in this currency.
   */
  @IsOptional()
  @IsString()
  @Length(3, 3)
  currency_code?: string;

  /* 1 unit of currency_code = exchange_rate units of the book currency; default: the FX table */
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 8, allowNaN: false, allowInfinity: false })
  @Min(0.00000001)
  exchange_rate?: number;

  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => PurchaseInvoiceLineDto)
  lines!: PurchaseInvoiceLineDto[];
}
