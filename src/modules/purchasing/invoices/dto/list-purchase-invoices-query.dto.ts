import { Transform, Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  Min,
} from 'class-validator';

import {
  INVOICE_MATCH_STATUSES,
  INVOICE_PAYMENT_STATUSES,
  INVOICE_STATUSES,
} from '../purchase-invoices.types';
import type {
  InvoiceMatchStatus,
  InvoicePaymentStatus,
  InvoiceStatus,
} from '../purchase-invoices.types';

export class ListPurchaseInvoicesQueryDto {
  @IsOptional()
  @IsIn(INVOICE_STATUSES)
  status?: InvoiceStatus;

  @IsOptional()
  @IsUUID()
  supplier_id?: string;

  @IsOptional()
  @IsIn(INVOICE_MATCH_STATUSES)
  match_status?: InvoiceMatchStatus;

  @IsOptional()
  @IsIn(INVOICE_PAYMENT_STATUSES)
  payment_status?: InvoicePaymentStatus;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'due_from must be YYYY-MM-DD' })
  due_from?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'due_to must be YYYY-MM-DD' })
  due_to?: string;

  /* internal number, supplier invoice number or supplier name */
  @IsOptional()
  @IsString()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  search?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;
}
