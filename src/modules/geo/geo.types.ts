export interface PaymentMethodEntry {
  code: string;
  name_ar: string;
  name_en: string;
  kind:
    | 'cash'
    | 'card'
    | 'scheme'
    | 'wallet'
    | 'instant_transfer'
    | 'bank_transfer'
    | 'cheque'
    | 'bnpl';
}

export interface DocumentLabels {
  invoice: { ar: string; en: string };
  simplified_invoice: { ar: string; en: string };
  credit_note: { ar: string; en: string };
  receipt: { ar: string; en: string };
  tax_total: { ar: string; en: string };
  tax_id: { ar: string; en: string };
}

export interface CountryPackRow {
  country_code: string;
  name_ar: string;
  name_en: string;
  status: 'draft' | 'published';
  version: number;
  effective_from: string | null;
  currency_code: string;
  currency_decimals: number;
  currency_symbol_ar: string;
  currency_symbol_en: string;
  default_locale: string;
  languages: string[];
  timezone: string;
  phone_dial_code: string;
  phone_national_regex: string;
  phone_example: string;
  vat_enabled: boolean;
  vat_standard_rate: string;
  vat_name_ar: string;
  vat_name_en: string;
  tax_id_label_ar: string;
  tax_id_label_en: string;
  tax_id_regex: string | null;
  date_format: string;
  week_start: number;
  weekend_days: number[];
  rtl: boolean;
  e_invoicing_system: string | null;
  document_labels: DocumentLabels;
  payment_methods: PaymentMethodEntry[];
  legal_review_status: 'pending' | 'reviewed';
  legal_reviewed_by: string | null;
  legal_reviewed_at: Date | null;
  legal_review_note: string | null;
  updated_by: string | null;
  updated_at: Date | null;
  created_at: Date;
}

export interface CountryPackVersionRow {
  id: string;
  country_code: string;
  version: number;
  effective_from: string | null;
  effective_to: string | null;
  snapshot: CountryPackRow;
  changed_by: string | null;
  created_at: Date;
}

export interface PaymentProviderRow {
  provider_code: string;
  name_ar: string;
  name_en: string;
  kind: string;
  countries: string[];
  countries_verified: boolean;
  currencies: string[];
  capabilities: Record<string, boolean>;
  adapter_status: 'built' | 'planned';
  is_enabled: boolean;
  public_config: Record<string, unknown>;
  sort_order: number;
  updated_by: string | null;
  updated_at: Date | null;
}

export interface BranchPackView {
  branch_id: string;
  branch_code: string;
  country_code: string | null;
  pack: CountryPackRow | null;
  note: string | null;
}

export interface ReadinessRow {
  country_code: string;
  name_en: string;
  pack_status: 'draft' | 'published';
  legal_review_status: 'pending' | 'reviewed';
  branches: number;
  e_invoicing_system: string | null;
  payment_providers_enabled: number;
  ready: boolean;
  blockers: string[];
}

export interface PhoneNormalized {
  country_code: string;
  valid: boolean;
  e164: string | null;
  national: string | null;
}
