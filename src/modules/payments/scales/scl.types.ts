export const SCALE_PROTOCOLS = [
  'generic_ascii',
  'cas_standard',
  'mettler_sics',
  'toledo_8217',
  'custom_regex',
  'json',
] as const;
export type ScaleProtocol = (typeof SCALE_PROTOCOLS)[number];

export const WEIGHT_UNITS = ['kg', 'g', 'lb', 'oz'] as const;
export type WeightUnit = (typeof WEIGHT_UNITS)[number];

export interface ParsedReading {
  /* decimal text, as the scale shows it (gross unless net_only) */
  weight: string;
  unit: WeightUnit | null;
  stable: boolean;
  overload: boolean;
  /* tare reported by the indicator itself (Toledo), else null */
  tare: string | null;
  /* the scale already shows a net weight (CAS "NT") */
  net_only: boolean;
}

export interface ScaleRow {
  id: string;
  branch_id: string;
  terminal_id: string | null;
  device_id: string | null;
  code: string;
  name: string;
  protocol: ScaleProtocol;
  protocol_config: Record<string, unknown>;
  unit: WeightUnit;
  decimals: number;
  capacity: string | null;
  stable_required: boolean;
  max_age_seconds: number;
  tare_preset: string;
  token_hash: string | null;
  token_rotated_at: Date | null;
  last_seen_at: Date | null;
  last_reading_at: Date | null;
  is_active: boolean;
  created_by: string | null;
  created_at: Date;
  updated_at: Date | null;
}

export interface ReadingRow {
  id: string;
  scale_id: string;
  branch_id: string;
  gross: string;
  tare: string;
  net: string;
  unit: WeightUnit;
  stable: boolean;
  overload: boolean;
  source: 'bridge' | 'manual';
  raw: string | null;
  client_generated_id: string | null;
  recorded_at: Date;
  received_at: Date;
  consumed_at: Date | null;
  consumed_purpose: 'pos_line' | 'goods_receipt' | 'other' | null;
  consumed_ref: string | null;
  consumed_by: string | null;
  created_by: string | null;
}

export interface CommandRow {
  id: string;
  scale_id: string;
  command: 'tare' | 'zero';
  status: 'pending' | 'sent' | 'done' | 'failed';
  result: string | null;
  created_by: string | null;
  created_at: Date;
  updated_at: Date | null;
}

export interface ItemWeighRow {
  id: string;
  scope: 'menu' | 'inventory';
  item_id: string;
  weigh_unit: WeightUnit;
  require_scale: boolean;
  tare_default: string;
  tolerance_pct: string;
  created_by: string | null;
  created_at: Date;
  updated_at: Date | null;
}
