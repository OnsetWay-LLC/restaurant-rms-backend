export interface DeliveryAccountRow {
  provider_id: string;
  book_branch_id: string;
  receivable_account_id: string;
  commission_expense_account_id: string;
}

export interface DeliveryAccountRef {
  account_id: string;
  code: string;
  name: string;
}

/*
 * GET /delivery/providers/:id/accounts — one row per branch of the
 * delivery company.
 */
export interface DeliveryBranchAccounts {
  branch_id: string;
  branch_name: string;
  /* the branch chart is set up */
  book_ready: boolean;
  receivable: DeliveryAccountRef | null;
  commission_expense: DeliveryAccountRef | null;
}

export interface DeliveryAccountIds {
  receivable_account_id: string;
  commission_expense_account_id: string;
}
