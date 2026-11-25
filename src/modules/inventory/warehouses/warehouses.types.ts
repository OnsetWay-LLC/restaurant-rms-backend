export type WarehouseType = 'parent' | 'child' | 'store';

export type WarehouseCostingMethod = 'fifo' | 'weighted_average';

export type WarehouseStatus = 'active' | 'frozen';

/*
 * FR-WHS-001 — storage kind. in_transit / scrap are system warehouses
 * (one each for the restaurant) and cannot be created or edited.
 */
export const USER_STORAGE_KINDS = [
  'general',
  'cold_storage',
  'freezer',
  'kitchen_prep',
] as const;

export type StorageKind =
  (typeof USER_STORAGE_KINDS)[number] | 'in_transit' | 'scrap';

export interface Warehouse {
  id: string;

  restaurant_profile_id: string;

  branch_id: string | null;

  code: string;

  name: string;

  warehouse_type: WarehouseType;

  storage_kind: StorageKind;

  costing_method: WarehouseCostingMethod;

  status: WarehouseStatus;

  is_active: boolean;

  frozen_at: Date | null;

  frozen_reason: string | null;

  frozen_by: string | null;

  is_system: boolean;

  archived_at: Date | null;

  /* Branch store flag (derived from warehouse_type). */
  is_store?: boolean;

  /*
   * Checklist item #1 (2026-10-26) — if set, archiving this
   * warehouse while it still has stock moves that stock here
   * automatically instead of being blocked.
   */
  relocation_warehouse_id: string | null;

  created_at: Date;

  updated_at: Date;
}

export interface CreateWarehouseRecord {
  id: string;

  restaurant_profile_id: string;

  branch_id: string | null;

  code: string;

  name: string;

  warehouse_type: WarehouseType;

  storage_kind: StorageKind;

  costing_method: WarehouseCostingMethod;

  status: WarehouseStatus;

  is_active: boolean;

  frozen_at: Date | null;

  frozen_reason: string | null;

  frozen_by: string | null;

  relocation_warehouse_id: string | null;
}

export interface UpdateWarehouseRecord {
  code?: string;

  name?: string;

  costing_method?: WarehouseCostingMethod;

  storage_kind?: StorageKind;

  relocation_warehouse_id?: string | null;

  updated_at: Date;
}
