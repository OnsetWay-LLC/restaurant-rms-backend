import type { GeoPolygon } from '../delivery.helpers';

export const ZONE_TYPES = ['polygon', 'radius', 'named_area'] as const;
export type ZoneType = (typeof ZONE_TYPES)[number];

export interface FeeTier {
  /* the order amount where the next tier starts; null = no limit */
  up_to: number | null;
  fee: number;
}

export interface ZoneRow {
  id: string;
  branch_id: string;
  name: string;
  zone_type: ZoneType;
  boundary: GeoPolygon | null;
  radius_m: number | null;
  areas: string[];
  areas_normalized: string[];
  fee_mode: 'fixed' | 'tiered';
  base_fee: string;
  fee_tiers: FeeTier[];
  min_order_amount: string;
  eta_minutes: number | null;
  priority: number;
  is_active: boolean;
  archived_at: Date | null;
  created_by: string | null;
  updated_by: string | null;
  created_at: Date;
  updated_at: Date | null;
}

export interface ZoneView extends Omit<ZoneRow, 'areas_normalized'> {
  branch_name: string;
  currency_code: string;
  /* radius zones: the branch point */
  center: { latitude: number; longitude: number } | null;
}

export interface ZoneResolution {
  branch_id: string;
  resolution: 'coordinates' | 'area';
  zone: { id: string; name: string; zone_type: ZoneType; priority: number };
  currency_code: string;
  /* null for a tiered fee when order_amount was not sent */
  delivery_fee: string | null;
  fee_mode: 'fixed' | 'tiered';
  fee_tiers: FeeTier[];
  min_order_amount: string;
  eta_minutes: number | null;
  below_min_order: boolean;
  amount_missing: string | null;
  /* other zones that also contain the address (lower priority) */
  other_matches: { id: string; name: string; priority: number }[];
}
