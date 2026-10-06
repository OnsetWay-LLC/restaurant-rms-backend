export const CONTRACT_TYPES = [
  'permanent',
  'fixed_term',
  'probation',
  'part_time',
] as const;
export type ContractType = (typeof CONTRACT_TYPES)[number];

export type ContractStatus = 'active' | 'expired' | 'terminated';

/*
 * Named allowances: { "housing": 50, "transport": 25 }.
 */
export type ContractAllowances = Record<string, number>;

export interface HrContract {
  id: string;
  employee_id: string;
  contract_type: ContractType;
  start_date: string;
  end_date: string | null;
  base_salary: string;
  currency_code: string;
  allowances: ContractAllowances;
  status: ContractStatus;
  previous_contract_id: string | null;
  termination_date: string | null;
  termination_reason: string | null;
  notes: string | null;
  created_by: string | null;
  updated_by: string | null;
  created_at: Date;
  updated_at: Date | null;
}

export interface HrContractRow extends HrContract {
  days_to_end: number | null;
  renewed_by_contract_id: string | null;
}

export interface HrContractView extends HrContract {
  allowances_total: string;
  days_to_end: number | null;
  renewed_by_contract_id: string | null;
}

export interface ExpiringContractRow extends HrContractRow {
  employee_code: string;
  employee_full_name: string;
  branch_id: string;
}

export interface ExpiringContractView extends HrContractView {
  employee_code: string;
  employee_full_name: string;
  branch_id: string;
}

export interface CreateContractRecord {
  employee_id: string;
  contract_type: ContractType;
  start_date: string;
  end_date: string | null;
  base_salary: string;
  currency_code: string;
  allowances: string;
  previous_contract_id: string | null;
  notes: string | null;
  created_by: string;
}

export interface ContractEmployeeRow {
  id: string;
  branch_id: string;
  employment_status: string;
  hire_date: string;
  currency_code: string;
}
