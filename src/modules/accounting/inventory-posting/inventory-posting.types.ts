export interface PostedEntryRef {
  id: string;
  entry_number: string;
}

/*
 * The part of an inventory movement row the posting needs.
 */
export interface PostingMovementRow {
  movement_group_id: string | null;
  movement_type: string;
  branch_id: string | null;
  warehouse_id: string;
  item_id: string;
  qty_signed: string;
  total_cost: string | null;
  reversed_movement_id: string | null;
  /* ACC-ENT: the transit warehouse belongs to the transfer's source */
  source_type?: string | null;
  source_ref_id?: string | null;
}

export interface SupplierAccountRow {
  id: string;
  name: string;
  payable_account_id: string | null;
}

export interface ItemLabelRow {
  id: string;
  sku: string;
  name: string;
  accounting_class: string | null;
}

export interface MovementGroupRow {
  id: string;
  movement_group_id: string | null;
}

/*
 * Journal entry looked up by its source (typed for the knex builder).
 */
export interface SourceEntryRow {
  id: string;
  entry_number: string;
  source_module: string | null;
  source_event_id: string | null;
}

/*
 * TRF — the stock account of a warehouse depends on its kind.
 */
export interface PostingWarehouseRow {
  id: string;
  storage_kind: string;
}
