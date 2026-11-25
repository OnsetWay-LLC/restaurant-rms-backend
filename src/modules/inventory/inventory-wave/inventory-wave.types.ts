export interface WarehouseRules {
  warehouse_id: string;
  storage_kind: string;
  temp_min: string | null;
  temp_max: string | null;
  max_capacity: string | null;
  capacity_unit_id: string | null;
  allowed_items_mode: 'off' | 'warn' | 'strict';
  allow_negative_stock: boolean;
}

export interface AllowedItem {
  item_id: string;
  sku: string;
  name: string;
  created_at: Date;
}

export interface WarehouseAccessGrant {
  id: string;
  warehouse_id: string;
  user_id: string;
  username: string | null;
  full_name: string | null;
  access_level: 'view' | 'operate';
  expires_at: Date | null;
  created_at: Date;
}

export interface WarehouseOccupancy {
  warehouse_id: string;
  max_capacity: string | null;
  capacity_unit_id: string | null;
  occupied: string;
  occupancy_percent: string | null;
  /* ok | warning (>= 80%) | full (>= 100%) | not_configured */
  status: 'ok' | 'warning' | 'full' | 'not_configured';
  items_counted: number;
  /* stock that could not be converted to the capacity unit */
  items_not_convertible: number;
}

export type ReservationStatus = 'active' | 'consumed' | 'released' | 'expired';

export interface StockReservation {
  id: string;
  item_id: string;
  warehouse_id: string;
  qty: string;
  consumed_qty: string;
  released_qty: string;
  remaining_qty: string;
  source_type: string;
  source_ref_id: string | null;
  status: ReservationStatus;
  notes: string | null;
  expires_at: Date | null;
  reserved_at: Date;
  reserved_by: string | null;
  closed_at: Date | null;
}

export interface AvailableToPromise {
  item_id: string;
  warehouse_id: string;
  warehouse_name: string | null;
  on_hand_qty: string;
  reserved_qty: string;
  transfer_reserved_qty: string;
  available_qty: string;
}
