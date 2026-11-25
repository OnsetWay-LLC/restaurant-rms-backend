import {
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
} from 'class-validator';

import {
  CASH_VOUCHER_KINDS,
  CASH_VOUCHER_METHODS,
  CASH_VOUCHER_PARTY_TYPES,
} from '../cash-vouchers.types';
import type {
  CashVoucherKind,
  CashVoucherMethod,
  CashVoucherPartyType,
} from '../cash-vouchers.types';

/*
 * POST /accounting/cash-vouchers
 * receipt (قبض): debit the cash / bank account, credit the party.
 * payment (صرف): debit the party, credit the cash / bank account.
 * The amount is the full amount, tax included.
 */
export class CreateCashVoucherDto {
  @IsIn(CASH_VOUCHER_KINDS)
  kind!: CashVoucherKind;

  /* ACC-ENT: the book (branch); default = the mother */
  @IsOptional()
  @IsUUID()
  book_branch_id?: string;

  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'voucher_date must be YYYY-MM-DD',
  })
  voucher_date!: string;

  /* the cash box / bank account the money goes in or out of */
  @IsUUID()
  cash_account_id!: string;

  @IsIn(CASH_VOUCHER_PARTY_TYPES)
  party_type!: CashVoucherPartyType;

  /* supplier / delivery_provider / employee id */
  @IsOptional()
  @IsUUID()
  party_id?: string;

  /*
   * party_type = employee: what the money is for. advance (default) →
   * employee advances account; salary → salaries payable account.
   */
  @IsOptional()
  @IsIn(['advance', 'salary'])
  employee_purpose?: 'advance' | 'salary';

  /* party_type = account: the other account */
  @IsOptional()
  @IsUUID()
  counter_account_id?: string;

  @Matches(/^\d{1,14}(\.\d{1,4})?$/, {
    message: 'amount must be a positive number with at most 4 decimals',
  })
  amount!: string;

  @IsOptional()
  @IsIn(CASH_VOUCHER_METHODS)
  payment_method?: CashVoucherMethod;

  /*
   * Refund of a supplier return (receipt + supplier only): the posted
   * return (or its debit note) the money comes back for.
   */
  @IsOptional()
  @IsUUID()
  source_return_id?: string;

  @IsOptional()
  @IsUUID()
  debit_note_id?: string;

  /* cheque number, bank reference… */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  reference?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;
}
