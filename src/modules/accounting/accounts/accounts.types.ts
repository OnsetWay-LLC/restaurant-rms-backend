import type {
  AccountType,
  FinancialStatement,
  NormalBalance,
} from '../accounting.constants';
import type { AccountNames } from '../chart-names.i18n';

export interface Account {
  id: string;
  /* ACC-ENT: the entity (branch) whose chart the account belongs to */
  book_branch_id: string;
  code: string;
  name: string;
  /* the name per language (ar, en, zh, de, es, pt, it, fr, tr); show names[lang] ?? name */
  names: AccountNames;
  account_type: AccountType;
  normal_balance: NormalBalance;
  statement: FinancialStatement;
  parent_account_id: string | null;
  level: number;
  is_postable: boolean;
  /* system account (posting rule) — cannot be removed or retyped */
  is_system: boolean;
  system_key: string | null;
  /* template code of its type node (levels 1–3) */
  type_code: string | null;
  /* 1108 — the mother's current account of this branch */
  counterpart_branch_id: string | null;
  is_other: boolean;
  /* linked copy: created by the mother, read-only in the branch */
  from_mother: boolean;
  /* scratch branch: the mother account it is consolidated into */
  mother_account_code: string | null;
  /* cash-flow statement class; null = the report's built-in rule */
  cash_flow_class: CashFlowClass | null;
  is_active: boolean;
  created_at: Date;
  created_by: string | null;
  updated_at: Date | null;
  updated_by: string | null;
}

export type CashFlowClass = 'cash' | 'operating' | 'investing' | 'financing';

export interface AccountTreeNode extends Account {
  children: AccountTreeNode[];
  /* with_balances=true: closing balance (natural sign) up to today */
  balance?: string;
}

export interface CreateAccountRecord {
  book_branch_id: string;
  code: string;
  name: string;
  names?: AccountNames;
  account_type: AccountType;
  normal_balance: NormalBalance;
  statement: FinancialStatement;
  parent_account_id: string | null;
  level: number;
  is_postable: boolean;
  is_system: boolean;
  system_key?: string | null;
  type_code?: string | null;
  counterpart_branch_id?: string | null;
  is_other?: boolean;
  from_mother?: boolean;
  is_active: boolean;
  created_by: string | null;
}

export interface UpdateAccountRecord {
  name?: string;
  names?: AccountNames;
  is_active?: boolean;
  mother_account_code?: string | null;
  cash_flow_class?: CashFlowClass | null;
}

export interface AccountListFilters {
  book_branch_ids?: string[];
  search?: string;
  account_type?: AccountType;
  is_active?: boolean;
  is_postable?: boolean;
  level?: number;
}

export interface AccountCodeRow {
  id: string;
  code: string;
}

export interface AccountCountRow {
  count: string;
}

export interface BookTree {
  branch_id: string;
  branch_name: string;
  is_mother: boolean;
  mode: string;
  linked_to_mother: boolean;
  accounts: AccountTreeNode[];
}

export interface AccountBalanceRow {
  account_id: string;
  debit: string;
  credit: string;
}
