export interface SupplierPaymentAllocationView {
  id: string;
  invoice_id: string;
  invoice_number: string;
  supplier_invoice_no: string;
  amount: string;
  voided: boolean;
  /* Z2_FIN: voided because the cheque bounced (invoice reopened) */
  bounced?: boolean;
  /* BR-PUR-13: set for a foreign-currency invoice */
  settlement_rate: string | null;
  cash_paid: string | null;
  fx_diff: string | null;
}

export interface SupplierPaymentView {
  voucher_id: string;
  voucher_number: string;
  voucher_date: string;
  book_branch_id: string;
  supplier_id: string;
  supplier_name: string;
  amount: string;
  allocated_amount: string;
  unallocated_amount: string;
  /* Z2_FIN: part of the voucher cut by a bounced cheque (not free to re-allocate) */
  bounced_amount: string;
  payment_method: string | null;
  reference: string | null;
  /* D20 */
  cash_account: { id: string; code: string; name: unknown } | null;
  status: 'posted' | 'voided';
  allocations: SupplierPaymentAllocationView[];
}

export interface PaginatedSupplierPayments {
  items: SupplierPaymentView[];
  total: number;
  page: number;
  limit: number;
}
