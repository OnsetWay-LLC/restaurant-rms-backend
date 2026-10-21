export const PROVIDER_TYPES = ['marketplace', 'fleet', 'hybrid'] as const;
export type ProviderType = (typeof PROVIDER_TYPES)[number];

export const INTEGRATION_MODES = ['webhook', 'polling', 'manual'] as const;
export type IntegrationMode = (typeof INTEGRATION_MODES)[number];

export interface ProviderContact {
  name?: string | null;
  phone?: string | null;
  email?: string | null;
}

export interface ProviderRow {
  id: string;
  code: string;
  name: string;
  provider_type: ProviderType;
  integration_mode: IntegrationMode;
  tax_number: string | null;
  contact: ProviderContact;
  api_key_encrypted: string | null;
  api_key_last4: string | null;
  webhook_secret_encrypted: string | null;
  webhook_secret_last4: string | null;
  credentials_rotated_at: Date | null;
  credentials_rotated_by: string | null;
  receivable_account_id: string | null;
  commission_expense_account_id: string | null;
  notes: string | null;
  is_active: boolean;
  archived_at: Date | null;
  created_by: string | null;
  updated_by: string | null;
  created_at: Date;
  updated_at: Date | null;
}

export interface ProviderTerms {
  id: string;
  provider_id: string;
  settlement_cycle: 'weekly' | 'biweekly' | 'monthly';
  settlement_grace_days: number;
  collection_mode: 'provider_collects' | 'restaurant_collects';
  commission_tax_treatment: 'taxable' | 'exempt';
  commission_tax_rate: string;
  price_tolerance: string;
  effective_from: string;
  effective_to: string | null;
  notes: string | null;
  created_by: string | null;
  created_at: Date;
}

export interface ProviderBranch {
  branch_id: string;
  branch_name: string;
  currency_code: string;
  external_store_id: string | null;
  is_active: boolean;
}

export interface ProviderView extends Omit<
  ProviderRow,
  | 'api_key_encrypted'
  | 'webhook_secret_encrypted'
  | 'api_key_last4'
  | 'webhook_secret_last4'
> {
  /* never the values: "••••••1234" or null */
  credentials: {
    api_key: string | null;
    webhook_secret: string | null;
    rotated_at: Date | null;
  };
  branches: ProviderBranch[];
  /* the terms in force today (null = none yet) */
  current_terms: ProviderTerms | null;
}

export interface ProviderList {
  items: ProviderView[];
  total: number;
  page: number;
  limit: number;
}
