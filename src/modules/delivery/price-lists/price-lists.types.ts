export const MARKUP_MODES = ['percent', 'amount', 'none'] as const;
export type MarkupMode = (typeof MARKUP_MODES)[number];

export const PRICE_LIST_STATUSES = ['draft', 'published', 'archived'] as const;
export type PriceListStatus = (typeof PRICE_LIST_STATUSES)[number];

export const PRICE_LIST_KINDS = ['item', 'combo', 'modifier'] as const;
export type PriceListKind = (typeof PRICE_LIST_KINDS)[number];

export interface PriceList {
  id: string;
  provider_id: string;
  branch_id: string | null;
  name: string;
  markup_mode: MarkupMode;
  markup_percent: string;
  markup_amount: string;
  rounding_step: string | null;
  currency_code: string;
  status: PriceListStatus;
  version_no: number;
  effective_from: string;
  generated_at: Date | null;
  published_at: Date | null;
  published_by: string | null;
  archived_at: Date | null;
  created_by: string | null;
  updated_by: string | null;
  created_at: Date;
  updated_at: Date | null;
}

export interface PriceListView extends PriceList {
  provider_name: string;
  branch_name: string | null;
  counts: {
    items: number;
    combos: number;
    modifiers: number;
    overrides: number;
  };
}

export interface PriceListItemRow {
  id: string;
  price_list_id: string;
  menu_item_id: string | null;
  combo_id: string | null;
  modifier_option_id: string | null;
  base_price: string;
  price: string;
  is_override: boolean;
}

export interface PriceListItemView extends PriceListItemRow {
  kind: PriceListKind;
  name: string;
  names: Record<string, string> | null;
  /* modifier options: the group name */
  group_name: string | null;
  /* no longer sold (inactive / archived / open price): blocks publishing */
  is_orphaned: boolean;
  /* platform price below the restaurant price: publish needs confirmation */
  below_base: boolean;
}

export interface PriceListItemPage {
  items: PriceListItemView[];
  total: number;
  page: number;
  limit: number;
}

export interface GenerateSummary {
  items: number;
  combos: number;
  modifiers: number;
  overrides_kept: number;
  /* lines of things no longer sold: kept and flagged (resolve before publish) */
  orphaned: number;
  /* open-price items are not sent to platforms */
  open_price_skipped: number;
  /* no price in the list currency (BR-MNU-08 "missing") */
  missing_price: { kind: PriceListKind; id: string; name: string }[];
  /* option prices exist in the restaurant currency only */
  modifiers_skipped_currency: boolean;
}

export interface GenerateResult {
  price_list: PriceListView;
  summary: GenerateSummary;
}
