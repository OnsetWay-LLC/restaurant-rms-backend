import type { IncomeTaxAdjustment, IncomeTaxResult } from './income-tax-calc';

export const INCOME_TAX_STATUSES = ['draft', 'approved', 'voided'] as const;
export type IncomeTaxStatus = (typeof INCOME_TAX_STATUSES)[number];

/* percent values, "20.0000"; null = not set */
export interface IncomeTaxSettings {
  book_branch_id: string;
  income_tax_rate: string | null;
  national_contribution_rate: string | null;
  updated_by: string | null;
  updated_at: Date | null;
}

export interface IncomeTaxReturnRow {
  id: string;
  book_branch_id: string;
  period_from: string;
  period_to: string;
  status: IncomeTaxStatus;
  accounting_profit: string;
  adjustments: IncomeTaxAdjustment[];
  additions_total: string;
  deductions_total: string;
  taxable_before_losses: string;
  loss_carried_forward: string;
  loss_used: string;
  taxable_profit: string;
  loss_for_year: string;
  loss_to_carry: string;
  income_tax_rate: string;
  income_tax: string;
  national_contribution_rate: string;
  national_contribution: string;
  total_tax: string;
  advance_payments: string;
  net_payable: string;
  notes: string | null;
  /* D20: same as net_payable, the name the frontend reads */
  net_due: string;
  journal_entry_id: string | null;
  reversal_entry_id: string | null;
  created_by: string | null;
  created_at: Date;
  approved_by: string | null;
  approved_at: Date | null;
  voided_by: string | null;
  voided_at: Date | null;
  void_reason: string | null;
}

/* what a read gives: the stored return (if any) and its figures */
export interface IncomeTaxView {
  book_branch_id: string;
  period_from: string;
  period_to: string;
  /* null: only calculated, not saved */
  return: IncomeTaxReturnRow | null;
  computed: IncomeTaxResult & {
    add_backs: string;
    deductions: string;
    profit_before_losses: string;
    net_due: string;
  };
  adjustments: IncomeTaxAdjustment[];
  /* what the journal entry of an approval books */
  entry_preview: {
    debit_account_key: 'income_tax_expense';
    credit_account_key: 'income_tax_payable';
    amount: string;
    entry_date: string;
    lines: {
      account_code: string | null;
      account_name: string | null;
      debit: string;
      credit: string;
    }[];
  } | null;
}
