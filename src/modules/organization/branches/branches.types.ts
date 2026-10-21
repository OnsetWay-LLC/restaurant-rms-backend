export type BranchContractType =
  'company_owned' | 'franchise' | 'managed_third_party';

export type BranchStatus = 'active' | 'inactive';

export interface Branch {
  id: string;

  restaurant_profile_id: string;

  parent_branch_id: string | null;

  hierarchy_path: string;

  level_no: number;

  code: string;

  name: string;

  contract_type: BranchContractType;

  is_head_office: boolean;

  currency_code: string;

  timezone_code: string;

  country_code: string;

  sales_channels: string[];

  /* DLV radius zones measure from here (decimal degrees) */
  latitude: string | null;

  longitude: string | null;

  status: BranchStatus;

  archived_at: Date | null;

  created_at: Date;

  updated_at: Date;
}

export interface CreateBranchRecord {
  id: string;

  restaurant_profile_id: string;

  parent_branch_id: string | null;

  hierarchy_path: string;

  level_no: number;

  code: string;

  name: string;

  contract_type: BranchContractType;

  is_head_office: boolean;

  currency_code: string;

  timezone_code: string;

  country_code: string;

  sales_channels?: string[];

  latitude?: string | null;

  longitude?: string | null;

  status: BranchStatus;
}

export interface UpdateBranchRecord {
  code?: string;

  name?: string;

  contract_type?: BranchContractType;

  currency_code?: string;

  timezone_code?: string;

  country_code?: string;

  sales_channels?: string[];

  latitude?: string | null;

  longitude?: string | null;

  status?: BranchStatus;

  updated_at: Date;
}

/*
 * Minimal branch information required by runtime UI,
 * such as the branch selector.
 *
 * This is intentionally smaller than the full Branch model.
 */
export interface AccessibleBranch {
  id: string;

  code: string;

  name: string;

  is_head_office: boolean;

  currency_code: string;

  timezone_code: string;

  country_code: string;

  sales_channels: string[];

  latitude: string | null;

  longitude: string | null;

  status: BranchStatus;
}
