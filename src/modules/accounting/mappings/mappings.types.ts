import type { MappingKey } from '../accounting.constants';

export interface AccountMappingRow {
  id: string;
  mapping_key: string;
  account_id: string;
  branch_id: string | null;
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

export interface BranchMappingOverride extends MappedAccount {
  branch_id: string;
}

export interface AccountMappingView {
  mapping_key: MappingKey;
  label: string;
  default: MappedAccount | null;
  branch_overrides: BranchMappingOverride[];
}

export interface MappingAccountRow {
  id: string;
  account_type: string;
  is_active: boolean;
  is_postable: boolean;
}

export interface MappingBranchRow {
  id: string;
}

export interface MappingResolveRow {
  mapping_key: string;
  account_id: string;
  branch_id: string | null;
}
