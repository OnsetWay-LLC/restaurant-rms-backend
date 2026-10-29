import type { MappingKey } from '../accounting.constants';

export interface AccountMappingRow {
  mapping_key: string;
  account_id: string;
  book_branch_id: string;
  account_code: string;
  account_name: string;
  updated_at: Date;
  updated_by: string | null;
}

export interface MappedAccount {
  account_id: string;
  account_code: string;
  account_name: string;
}

export interface AccountMappingView {
  mapping_key: MappingKey;
  label: string;
  account: MappedAccount | null;
}

export interface BookMappingsView {
  book_branch_id: string;
  mode: string;
  /* only a scratch book (not a linked copy) maps its own accounts */
  editable: boolean;
  unmapped_keys: MappingKey[];
  items: AccountMappingView[];
}

export interface MappingAccountRow {
  id: string;
  book_branch_id: string;
  code: string;
  account_type: string;
  level: number;
  is_active: boolean;
  is_postable: boolean;
}
