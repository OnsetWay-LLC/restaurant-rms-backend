export interface UomUnit {
  id: string;

  category_id: string;

  code: string;
  name: string;
  symbol: string;

  factor_to_category_base: string;

  decimal_places: number;
  allow_fractional: boolean;

  is_system_defined: boolean;
  is_active: boolean;

  created_at: Date;
  updated_at: Date;
}

export interface CreateUomUnitRecord {
  id: string;

  category_id: string;

  code: string;
  name: string;
  symbol: string;

  factor_to_category_base: number;

  decimal_places: number;
  allow_fractional: boolean;

  is_system_defined: boolean;
  is_active: boolean;
}

export interface UpdateUomUnitRecord {
  name?: string;
  symbol?: string;
  decimal_places?: number;
  allow_fractional?: boolean;
  is_active?: boolean;

  updated_at: Date;
}

export interface UomUnitListFilters {
  category_id?: string;
  is_active?: boolean;

  limit: number;
  offset: number;
}

export interface UomUnitListResult {
  items: UomUnit[];
  total: number;
  page: number;
  limit: number;
}
