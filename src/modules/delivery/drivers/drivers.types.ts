export const VEHICLE_TYPES = [
  'motorcycle',
  'car',
  'bicycle',
  'on_foot',
] as const;
export type VehicleType = (typeof VEHICLE_TYPES)[number];

export const AVAILABILITY = [
  'off_shift',
  'available',
  'on_delivery',
  'on_break',
  'suspended',
] as const;
export type Availability = (typeof AVAILABILITY)[number];

export interface DriverRow {
  id: string;
  employee_id: string | null;
  name: string;
  phone: string;
  vehicle_type: VehicleType;
  vehicle_plate: string | null;
  license_no: string | null;
  license_expiry: string | null;
  max_concurrent_orders: number;
  availability_status: Availability;
  status_reason: string | null;
  status_changed_at: Date | null;
  notes: string | null;
  is_active: boolean;
  archived_at: Date | null;
  created_by: string | null;
  updated_by: string | null;
  created_at: Date;
  updated_at: Date | null;
}

export interface DriverShift {
  id: string;
  driver_id: string;
  branch_id: string;
  branch_name?: string;
  status: 'open' | 'closed';
  started_at: Date;
  started_by: string | null;
  ended_at: Date | null;
  ended_by: string | null;
  notes: string | null;
}

export interface DriverView extends DriverRow {
  employee: { id: string; employee_code: string; full_name: string } | null;
  branches: { id: string; name: string }[];
  license_expired: boolean;
  open_shift: DriverShift | null;
  /* active orders come with the POS / dispatch; 0 until then */
  active_orders: number;
}

export interface DriverList {
  items: DriverView[];
  total: number;
  page: number;
  limit: number;
}
