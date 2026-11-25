export const CASH_VOUCHER_KINDS = ['receipt', 'payment'] as const;

export type CashVoucherKind = (typeof CASH_VOUCHER_KINDS)[number];

/*
 * Who the money is from / to. `account` = any other account of the book
 * (expense paid in cash, owner contribution, bank charges…); the others
 * resolve their own account automatically.
 */
export const CASH_VOUCHER_PARTY_TYPES = [
  'supplier',
  'delivery_provider',
  'customer',
  'employee',
  'account',
] as const;

export type CashVoucherPartyType = (typeof CASH_VOUCHER_PARTY_TYPES)[number];

export const CASH_VOUCHER_METHODS = [
  'cash',
  'bank_transfer',
  'cheque',
  'card',
  'wallet',
] as const;

export type CashVoucherMethod = (typeof CASH_VOUCHER_METHODS)[number];

export interface CashVoucherRow {
  id: string;
  voucher_number: string;
  kind: CashVoucherKind;
  voucher_date: string;
  book_branch_id: string;
  cash_account_id: string;
  counter_account_id: string;
  party_type: CashVoucherPartyType;
  party_id: string | null;
  amount: string;
  payment_method: CashVoucherMethod | null;
  reference: string | null;
  description: string | null;
  journal_entry_id: string;
  source_return_id: string | null;
  debit_note_id: string | null;
  created_by: string | null;
  created_at: Date;
}

export interface AccountRef {
  id: string;
  code: string;
  name: string;
}

export interface CashVoucherView extends Omit<
  CashVoucherRow,
  'cash_account_id' | 'counter_account_id'
> {
  cash_account: AccountRef;
  counter_account: AccountRef;
  party_name: string | null;
  /* posted until its entry is reversed */
  status: 'posted' | 'voided';
  journal_entry_number: string;
  void_reason: string | null;
  voided_at: Date | null;
}

export interface PaginatedCashVouchers {
  items: CashVoucherView[];
  total: number;
  page: number;
  limit: number;
}
