export type WarehouseType = 'parent' | 'child';

export type WarehouseCostingMethod = 'fifo' | 'weighted_average';

export type WarehouseStatus = 'active' | 'frozen';

export interface Warehouse {
  id: string;

  restaurant_profile_id: string;

  branch_id: string | null;

  code: string;

  name: string;

  warehouse_type: WarehouseType;

  costing_method: WarehouseCostingMethod;

  status: WarehouseStatus;

  is_active: boolean;

  frozen_at: Date | null;

  frozen_reason: string | null;

  frozen_by: string | null;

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

  costing_method: WarehouseCostingMethod;

  status: WarehouseStatus;

  is_active: boolean;

  frozen_at: Date | null;

  frozen_reason: string | null;

  frozen_by: string | null;
}

export interface UpdateWarehouseRecord {
  code?: string;

  name?: string;

  costing_method?: WarehouseCostingMethod;

  updated_at: Date;
}
