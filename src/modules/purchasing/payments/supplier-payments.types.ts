export interface SupplierPaymentAllocationView {
  id: string;
  invoice_id: string;
  invoice_number: string;
  supplier_invoice_no: string;
  amount: string;
  voided: boolean;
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
  payment_method: string | null;
  reference: string | null;
  status: 'posted' | 'voided';
  allocations: SupplierPaymentAllocationView[];
}

export interface PaginatedSupplierPayments {
  items: SupplierPaymentView[];
  total: number;
  page: number;
  limit: number;
}
