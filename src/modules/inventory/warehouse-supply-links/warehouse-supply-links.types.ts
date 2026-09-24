export interface WarehouseSupplyLink {
  id: string;

  source_warehouse_id: string;
  target_warehouse_id: string;

  priority: number;
  is_active: boolean;

  created_at: Date;
  updated_at: Date;
}

export interface CreateWarehouseSupplyLinkRecord {
  id: string;

  source_warehouse_id: string;
  target_warehouse_id: string;

  priority: number;
  is_active: boolean;
}
