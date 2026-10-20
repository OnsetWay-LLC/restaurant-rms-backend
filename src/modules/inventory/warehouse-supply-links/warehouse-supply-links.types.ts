export type SupplyLinkSourceType = 'warehouse' | 'supplier';

export type SupplyLinkOrigin = 'auto' | 'manual';

export interface WarehouseSupplyLink {
  id: string;

  source_type: SupplyLinkSourceType;

  /*
   * source_type = 'warehouse'.
   */
  source_warehouse_id: string | null;

  /*
   * source_type = 'supplier': a specific supplier, or NULL = any supplier.
   */
  source_supplier_id: string | null;

  target_warehouse_id: string;

  priority: number;
  is_active: boolean;

  origin: SupplyLinkOrigin;

  created_at: Date;
  updated_at: Date;
}

/*
 * List / detail shape with names for the screens.
 */
export interface WarehouseSupplyLinkView extends WarehouseSupplyLink {
  source_warehouse_code: string | null;
  source_warehouse_name: string | null;
  source_warehouse_type: string | null;
  source_branch_id: string | null;
  source_branch_name: string | null;

  source_supplier_code: string | null;
  source_supplier_name: string | null;

  target_warehouse_code: string;
  target_warehouse_name: string;
  target_warehouse_type: string;
  target_branch_id: string | null;
  target_branch_name: string | null;
}

export interface CreateWarehouseSupplyLinkRecord {
  id: string;

  source_type: SupplyLinkSourceType;
  source_warehouse_id: string | null;
  source_supplier_id: string | null;
  target_warehouse_id: string;

  priority: number;
  is_active: boolean;
  origin: SupplyLinkOrigin;

  created_by: string;
}

/*
 * Dropdown row (D9): a warehouse reachable through an active link.
 */
export interface LinkedWarehouseOption {
  link_id: string;
  warehouse_id: string;
  code: string;
  name: string;
  warehouse_type: string;
  branch_id: string | null;
  branch_name: string | null;
  status: string;
  priority: number;
}

export interface SupplyLinkFilters {
  warehouse_id?: string;
  source_type?: SupplyLinkSourceType;
  origin?: SupplyLinkOrigin;
  is_active?: boolean;
  supplier_id?: string;
}
