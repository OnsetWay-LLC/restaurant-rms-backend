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
  item_id: string;
  qty_signed: string;
  total_cost: string | null;
  reversed_movement_id: string | null;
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
}

export interface MovementGroupRow {
  id: string;
  movement_group_id: string | null;
}
