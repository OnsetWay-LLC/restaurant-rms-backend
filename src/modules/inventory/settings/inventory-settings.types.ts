/*
 * app.inv_settings — one row (id = 1).
 */
export interface InventorySettings {
  id: number;

  /*
   * Project decision: negative stock is allowed only when this AND
   * the item flag (inv_items.allow_negative_stock) are both true.
   */
  allow_negative_stock: boolean;

  /*
   * FR-INV-003 — a batch becomes near_expiry when it expires within
   * this many days.
   */
  near_expiry_alert_days: number;

  /*
   * Pending_Changes D1 — changed with PUT
   * /inventory/warehouse-supply-links/mode.
   */
  supply_link_mode: 'automatic' | 'manual';

  /*
   * Direct movements (movements screen) leave a posted in / out
   * voucher behind them automatically. Owner can switch it off.
   */
  auto_voucher_for_movements: boolean;

  updated_at: Date | null;
  updated_by: string | null;
}

export interface UpdateInventorySettingsRecord {
  allow_negative_stock?: boolean;
  near_expiry_alert_days?: number;
  auto_voucher_for_movements?: boolean;
}
