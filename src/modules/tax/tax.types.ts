/*
 * TAX part T-1 — tax setup types.
 * Numbers from NUMERIC columns come back as strings (pg).
 */
export const TAX_CHANNELS = [
  'dine_in',
  'takeaway',
  'delivery',
  'drive_thru',
  'kiosk',
  'qr_order',
] as const;
export type TaxChannel = (typeof TAX_CHANNELS)[number];

export const TAX_BASES = ['item', 'channel'] as const;
export type TaxBasis = (typeof TAX_BASES)[number];

export const TAX_TREATMENTS = ['standard', 'zero_rated', 'exempt'] as const;
export type TaxTreatment = (typeof TAX_TREATMENTS)[number];

export const SERVICE_CHARGE_TREATMENTS = ['revenue', 'staff_payable'] as const;
export type ServiceChargeTreatment = (typeof SERVICE_CHARGE_TREATMENTS)[number];

export const TAX_PERIOD_MONTHS = [1, 2, 3, 4, 6, 12] as const;

export interface TaxSettings {
  tax_basis: TaxBasis | null;
  price_includes_tax: boolean | null;
  service_charge_enabled: boolean;
  service_charge_rate: string | null;
  service_charge_taxable: boolean | null;
  service_charge_treatment: ServiceChargeTreatment | null;
  service_charge_channels: TaxChannel[];
  tax_period_months: number | null;
  tax_period_start_date: string | null;
  updated_by: string | null;
  updated_at: Date | null;
}

export interface ExemptItem {
  item_id: string;
  name: string;
}

export interface TaxSettingsView extends TaxSettings {
  service_charge_exempt_items: ExemptItem[];
}

export interface TaxGroup {
  id: string;
  code: string;
  name: string;
  description: string | null;
  tax_treatment: TaxTreatment;
  is_active: boolean;
  created_at: Date;
  updated_at: Date | null;
}

export interface TaxRate {
  id: string;
  tax_group_id: string;
  tax_group_code: string;
  tax_group_name: string;
  country_code: string;
  rate_value: string;
  effective_from: string;
  effective_to: string | null;
  created_by: string | null;
  created_at: Date;
  cancelled_at: Date | null;
}

export interface BranchRate {
  id: string;
  branch_id: string;
  branch_name: string;
  tax_group_id: string;
  tax_group_code: string;
  tax_group_name: string;
  rate_value: string;
  effective_from: string;
  effective_to: string | null;
  reason: string;
  created_by: string | null;
  created_by_name: string | null;
  created_at: Date;
  ended_at: Date | null;
  cancelled_at: Date | null;
}

export interface BranchRow {
  id: string;
  code: string;
  name: string;
  country_code: string;
  currency_code: string;
  timezone_code: string;
  is_head_office: boolean;
  status: string;
}

export interface BranchTaxConfig {
  branch_id: string;
  tax_registration_number: string | null;
  commercial_registration_number: string | null;
  einvoice_system: string | null;
  exemption_approval_threshold: string | null;
  updated_by: string | null;
  updated_at: Date | null;
}

export interface BranchTaxView extends BranchRow {
  tax_registration_number: string | null;
  commercial_registration_number: string | null;
  einvoice_system: string | null;
  exemption_approval_threshold: string | null;
  active_overrides: number;
}

export interface EffectiveGroupRate {
  tax_group_id: string;
  tax_group_code: string;
  tax_group_name: string;
  tax_treatment: TaxTreatment;
  head_office_rate: string | null;
  branch_rate: string | null;
  effective_rate: string | null;
  source: 'head_office' | 'branch' | 'treatment' | 'missing';
  branch_override_id: string | null;
}

export interface ChannelGroup {
  channel: TaxChannel;
  tax_group_id: string | null;
  tax_group_code: string | null;
  tax_group_name: string | null;
  tax_group_active: boolean | null;
}

export interface OverrideView extends BranchRate {
  country_code: string;
  head_office_rate: string | null;
  difference: string | null;
  status: 'active' | 'scheduled' | 'ended' | 'cancelled';
}

export interface SetupIssue {
  severity: 'error' | 'warning';
  code: string;
  message: string;
  branch_id?: string;
  channel?: string;
  tax_group_code?: string;
  country_code?: string;
  count?: number;
  codes?: string[];
}

export interface AuditRow {
  id: string;
  entity: string;
  entity_id: string | null;
  branch_id: string | null;
  action: string;
  old_values: unknown;
  new_values: unknown;
  changed_by: string | null;
  changed_by_name: string | null;
  changed_at: Date;
}
