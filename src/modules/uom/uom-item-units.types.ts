export type UomItemUnitRole =
  'base' | 'alternate' | 'purchase' | 'issue' | 'sale';

export interface UomItemUnit {
  id: string;

  item_id: string;
  unit_id: string;

  roles: UomItemUnitRole[];

  parent_item_unit_id: string | null;
  level_order: number;

  factor_to_parent: string;
  factor_to_base: string;

  decimal_places_override: number | null;

  show_dual_display: boolean;
  dual_display_unit_id: string | null;

  effective_from: Date;
  effective_to: Date | null;

  revision_reason: string | null;

  is_active: boolean;

  created_at: Date;
  updated_at: Date | null;

  created_by: string | null;
  updated_by: string | null;
}

export interface CreateUomItemUnitRecord {
  item_id: string;
  unit_id: string;

  roles: UomItemUnitRole[];

  parent_item_unit_id?: string | null;
  level_order?: number;

  factor_to_parent?: number;
  factor_to_base: number;

  decimal_places_override?: number | null;

  show_dual_display?: boolean;
  dual_display_unit_id?: string | null;

  effective_from?: Date;
  effective_to?: Date | null;

  revision_reason?: string | null;

  is_active?: boolean;

  created_by?: string | null;
  updated_by?: string | null;
}

export interface UpdateUomItemUnitRecord {
  unit_id?: string;

  roles?: UomItemUnitRole[];

  parent_item_unit_id?: string | null;
  level_order?: number;

  factor_to_parent?: number;
  factor_to_base?: number;

  decimal_places_override?: number | null;

  show_dual_display?: boolean;
  dual_display_unit_id?: string | null;

  effective_to?: Date | null;
  revision_reason?: string | null;

  is_active?: boolean;

  updated_at?: Date;
}

export interface UomItemUnitListResult {
  items: UomItemUnit[];

  total: number;
  page: number;
  limit: number;
}
export interface UomItemDefaultUnits {
  item_id: string;

  purchase_unit_id: string;
  issue_unit_id: string;

  sale_unit_id: string | null;
}

export interface SetUomItemDefaultUnits {
  purchase_unit_id?: string | null;
  issue_unit_id?: string | null;
  sale_unit_id?: string | null;
}
export interface UomItemUnitHierarchyResult {
  item_id: string;
  items: UomItemUnit[];
}
export interface UomItemUnitRevisionResult {
  item: UomItemUnit;

  created_new_version: boolean;

  warning: string | null;
}

export interface UomItemUnitHistoryResult {
  items: UomItemUnit[];

  total: number;
  page: number;
  limit: number;
}
