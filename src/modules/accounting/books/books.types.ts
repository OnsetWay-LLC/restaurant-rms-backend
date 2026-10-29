import type { BookMode } from '../accounting.constants';

export interface AccBook {
  branch_id: string;
  is_mother: boolean;
  mode: BookMode;
  linked_to_mother: boolean;
  root_codes: Record<string, string> | null;
  cash_account_mode: 'per_branch' | 'per_drawer';
  created_at: Date;
  created_by: string | null;
}

export interface BookBranchRow {
  id: string;
  name: string;
  code: string | null;
  is_head_office: boolean;
  status: string;
}

export interface BookView {
  branch_id: string;
  branch_name: string;
  is_mother: boolean;
  initialized: boolean;
  mode: BookMode | null;
  linked_to_mother: boolean;
  cash_account_mode: 'per_branch' | 'per_drawer' | null;
  /* the mode a new book of this branch takes by default */
  default_mode: BookMode | null;
  accounts_count: number;
  unmapped_keys: string[];
  /* every system account is mapped: automatic postings can run */
  ready_to_post: boolean;
}
