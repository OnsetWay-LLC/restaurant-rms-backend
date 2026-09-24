export type UomDimension =
  'weight' | 'volume' | 'count' | 'length' | 'area' | 'time' | 'other';

export interface UomCategory {
  id: string;

  code: string;
  name: string;
  dimension: UomDimension;

  canonical_base_unit_id: string | null;

  is_system_defined: boolean;
  is_active: boolean;

  created_at: Date;
  updated_at: Date;
}

export interface CreateUomCategoryRecord {
  id: string;

  code: string;
  name: string;
  dimension: UomDimension;

  is_system_defined: boolean;
  is_active: boolean;
}

export interface UpdateUomCategoryRecord {
  name?: string;
  is_active?: boolean;
  updated_at: Date;
}

export interface UomCategoryListFilters {
  dimension?: UomDimension;
  limit: number;
  offset: number;
}

export interface UomCategoryListResult {
  items: UomCategory[];
  total: number;
  page: number;
  limit: number;
}
