import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsArray,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Length,
  Matches,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

import { PurchaseInvoiceLineDto } from './purchase-invoice-line.dto';

/*
 * PATCH /purchasing/invoices/:id (draft only). `lines`, when sent,
 * replaces all the lines. The supplier cannot change.
 */
export class UpdatePurchaseInvoiceDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  supplier_invoice_no?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'invoice_date must be YYYY-MM-DD',
  })
  invoice_date?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'due_date must be YYYY-MM-DD' })
  due_date?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;

  @IsOptional()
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

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => PurchaseInvoiceLineDto)
  lines?: PurchaseInvoiceLineDto[];
}
