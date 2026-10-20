export const SUPPLIER_STATUSES = ['active', 'inactive', 'blacklisted'] as const;

export type SupplierStatus = (typeof SUPPLIER_STATUSES)[number];

export interface Supplier {
  id: string;
  code: string;
  name: string;
  tax_registration_no: string | null;
  phone: string | null;
  email: string | null;
  payment_terms_days: number;
  category: string | null;
  status: SupplierStatus;
  blacklist_reason: string | null;
  payable_account_id: string | null;
  archived_at: Date | null;
  created_at: Date;
  created_by: string | null;
  updated_at: Date | null;
  updated_by: string | null;
}

/*
 * With the code / name of the supplier's payable account.
 */
export interface SupplierView extends Supplier {
  payable_account_code: string | null;
  payable_account_name: string | null;
}

export interface SupplierListFilters {
  search?: string;
  status?: SupplierStatus;
  limit: number;
  offset: number;
}

export interface PaginatedSuppliers {
  items: SupplierView[];
  total: number;
  page: number;
  limit: number;
}

export interface CountRow {
  count: string;
}
