export interface UomConversionInput {
  item_id: string;
  from_unit_id: string;
  to_unit_id: string;
  qty: number;
}

export interface UomConversionResult {
  item_id: string;

  from_unit_code: string;
  to_unit_code: string;

  qty_input: number;
  qty_converted: number;

  conversion_path: string[];
}
