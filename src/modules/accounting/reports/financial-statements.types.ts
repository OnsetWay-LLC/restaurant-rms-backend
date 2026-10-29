/*
 * Checklist item #6 (2026-10-27) — the four standard financial
 * statements and the tax return, per book (ACC-ENT). Every amount is a
 * string with 4 decimals, signed as it contributes to the statement
 * (a contra account shows a negative amount).
 */

export interface StatementAccountLine {
  account_id: string;
  code: string;
  name: string;
  amount: string;
}

/*
 * A level-3 group of the chart (e.g. 4101 Food sales) with its
 * level-4 accounts.
 */
export interface StatementGroup {
  code: string;
  name: string;
  amount: string;
  accounts: StatementAccountLine[];
}

export interface StatementSection {
  key: string;
  label: string;
  total: string;
  groups: StatementGroup[];
}

export interface StatementBase {
  /* the book the statement is drawn from */
  book_branch_id: string;
  /* line-level branch filter, when sent */
  branch_id: string | null;
}

export interface IncomeStatementSummary {
  net_sales: string;
  cost_of_sales: string;
  gross_profit: string;
  /* gross profit / net sales × 100 (2 decimals), null when no sales */
  gross_margin_pct: string | null;
  operating_expenses: string;
  operating_profit: string;
  financial_expenses: string;
  other_income: string;
  other_expenses: string;
  net_income: string;
}

export interface IncomeStatementView extends StatementBase {
  from: string | null;
  to: string;
  sections: StatementSection[];
  summary: IncomeStatementSummary;
}

export interface BalanceSheetView extends StatementBase {
  as_of: string;
  sections: StatementSection[];
  /*
   * Profit / loss of every period up to `as_of` that has not been
   * moved to equity by a closing entry (there is no year-end closing
   * yet): shown inside equity so the sheet balances.
   */
  current_result: string;
  total_assets: string;
  total_liabilities: string;
  total_equity: string;
  total_liabilities_and_equity: string;
  is_balanced: boolean;
  difference: string;
}

export interface EquityChangeRow {
  key: string;
  label: string;
  code: string | null;
  opening: string;
  additions: string;
  deductions: string;
  closing: string;
}

export interface EquityChangesView extends StatementBase {
  from: string;
  to: string;
  rows: EquityChangeRow[];
  total_opening: string;
  total_additions: string;
  total_deductions: string;
  total_closing: string;
}

export interface CashFlowSection {
  key: 'operating' | 'investing' | 'financing';
  label: string;
  total: string;
  groups: StatementGroup[];
}

export interface CashFlowView extends StatementBase {
  from: string;
  to: string;
  /* indirect method: starts from the net income of the period */
  net_income: string;
  /* moved in the period, shown by the built-in code rule (no own class) */
  unclassified_accounts: { account_id: string; code: string; name: string }[];
  sections: CashFlowSection[];
  opening_cash: string;
  net_change: string;
  closing_cash: string;
  /* closing − (opening + net change): 0 when the statement reconciles */
  difference: string;
  cash_accounts: { account_id: string; code: string; name: string }[];
}

export interface TaxReturnAccount {
  account_id: string;
  code: string;
  name: string;
}

export interface TaxReturnView extends StatementBase {
  from: string;
  to: string;
  /* sales accounts net of discounts and returns, before tax */
  net_sales: string;
  output_vat: {
    /* credits to the VAT payable account(s) in the period */
    collected: string;
    /* debits (returns, corrections); payments to the authority are in `settlements` */
    reductions: string;
    net: string;
    accounts: TaxReturnAccount[];
  };
  input_vat: {
    /* debits to the input VAT account(s) in the period */
    claimed: string;
    /* credits (returns to suppliers, corrections) */
    reductions: string;
    net: string;
    accounts: TaxReturnAccount[];
  };
  /* output net − input net: positive = payable, negative = refundable */
  net_vat_for_period: string;
  /* balance of (output − input) before `from` (carried forward) */
  opening_balance: string;
  /* paid to / refunded by the authority through cash vouchers */
  settlements: {
    paid: string;
    refunded: string;
    /* paid − refunded */
    net_paid: string;
  };
  /* opening + net_vat_for_period − settlements.net_paid: still owed (+) or refundable (−) */
  closing_balance: string;
  /* false when the book has no VAT account mapped */
  vat_accounts_mapped: boolean;
}
