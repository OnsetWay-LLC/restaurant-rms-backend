import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  ValidateNested,
} from 'class-validator';

import { CASH_VOUCHER_METHODS } from '../../../accounting/cash-vouchers/cash-vouchers.types';
import type { CashVoucherMethod } from '../../../accounting/cash-vouchers/cash-vouchers.types';

export const MONEY_PATTERN = /^\d{1,14}(\.\d{1,4})?$/;
export const RATE_PATTERN = /^\d{1,10}(\.\d{1,8})?$/;

export class PaymentAllocationDto {
  @IsUUID()
  invoice_id!: string;

  @Matches(MONEY_PATTERN, {
    message: 'amount must be a positive number with at most 4 decimals',
  })
  amount!: string;
}

/* POST /purchasing/payments */
export class CreateSupplierPaymentDto {
  @IsUUID()
  supplier_id!: string;

  @IsUUID()
  cash_account_id!: string;

  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'voucher_date must be YYYY-MM-DD',
  })
  voucher_date!: string;

  @IsOptional()
  @IsIn(CASH_VOUCHER_METHODS)
  payment_method?: CashVoucherMethod;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  reference?: string;

  /*
   * BR-PUR-13 — only for foreign-currency invoices: 1 unit of the invoice
   * currency = settlement_rate units of the book currency on the payment
   * date. Left out, the FX table decides.
   */
  @IsOptional()
  @Matches(RATE_PATTERN, {
    message:
      'settlement_rate must be a positive number with at most 8 decimals',
  })
  settlement_rate?: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => PaymentAllocationDto)
  allocations!: PaymentAllocationDto[];
}

/* POST /purchasing/invoices/:id/payments — single-invoice shortcut */
export class PayInvoiceDto {
  @IsUUID()
  cash_account_id!: string;

  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'voucher_date must be YYYY-MM-DD',
  })
  voucher_date!: string;

  @Matches(MONEY_PATTERN, {
    message: 'amount must be a positive number with at most 4 decimals',
  })
  amount!: string;

  @IsOptional()
  @IsIn(CASH_VOUCHER_METHODS)
  payment_method?: CashVoucherMethod;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  reference?: string;

  /*
   * BR-PUR-13 — only for foreign-currency invoices: 1 unit of the invoice
   * currency = settlement_rate units of the book currency on the payment
   * date. Left out, the FX table decides.
   */
  @IsOptional()
  @Matches(RATE_PATTERN, {
    message:
      'settlement_rate must be a positive number with at most 8 decimals',
  })
  settlement_rate?: string;
}
