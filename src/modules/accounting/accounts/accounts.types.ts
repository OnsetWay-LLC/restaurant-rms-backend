import type { AccountType, NormalBalance } from '../accounting.constants';

export interface Account {
  id: string;
  code: string;
  name: string;
  account_type: AccountType;
  normal_balance: NormalBalance;
  parent_account_id: string | null;
  level: number;
  is_postable: boolean;
  is_system: boolean;
  is_active: boolean;
  created_at: Date;
  created_by: string | null;
  updated_at: Date | null;
  updated_by: string | null;
}

export interface AccountTreeNode extends Account {
  children: AccountTreeNode[];
}

export interface CreateAccountRecord {
  code: string;
  name: string;
  account_type: AccountType;
  normal_balance: NormalBalance;
  parent_account_id: string | null;
  level: number;
  is_postable: boolean;
  is_system: boolean;
  is_active: boolean;
  created_by: string;
}

export interface ChartStatus {
  initialized: boolean;
  accounts_count: number;
  unmapped_keys: string[];
}

export interface UpdateAccountRecord {
  name?: string;
  is_active?: boolean;
}

export interface AccountListFilters {
  search?: string;
  account_type?: AccountType;
  is_active?: boolean;
  is_postable?: boolean;
}

export interface AccountCodeRow {
  id: string;
  code: string;
}

export interface AccountCountRow {
  count: string;
}
