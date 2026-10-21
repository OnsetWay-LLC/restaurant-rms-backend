export const MAPPING_KINDS = ['item', 'modifier'] as const;
export type MappingKind = (typeof MAPPING_KINDS)[number];

export const MAPPING_TYPES = ['one_to_one', 'composite'] as const;
export type MappingType = (typeof MAPPING_TYPES)[number];

/* SRS FR-DLV-015: suggestions at 85 % similarity or more */
export const SUGGEST_THRESHOLD = 0.85;

export interface CatalogEntry {
  id: string;
  provider_id: string;
  branch_id: string | null;
  kind: MappingKind;
  code: string;
  name: string;
  price: string | null;
  imported_at: Date;
  imported_by: string | null;
}

export interface CatalogImportResult {
  added: number;
  updated: number;
  removed: number;
}

export interface MappingComponent {
  menu_item_id: string | null;
  combo_id: string | null;
  name: string;
  quantity: string;
  status: string;
  archived: boolean;
}

export interface MenuMapping {
  id: string;
  provider_id: string;
  branch_id: string | null;
  kind: MappingKind;
  provider_code: string;
  provider_name: string | null;
  modifier_option_id: string | null;
  mapping_type: MappingType;
  match_source: 'manual' | 'suggested_confirmed';
  similarity_score: string | null;
  status: 'active' | 'void';
  voided_at: Date | null;
  voided_by: string | null;
  created_by: string | null;
  created_at: Date;
}

export interface MenuMappingView extends MenuMapping {
  components: MappingComponent[];
  modifier_option: { id: string; name: string; status: string } | null;
  /* a component (or the option) is archived / not active */
  broken: boolean;
}

export interface MappingSuggestion {
  catalog_id: string;
  provider_code: string;
  provider_name: string;
  best: SuggestionTarget;
  alternatives: SuggestionTarget[];
}

export interface SuggestionTarget {
  /* item kind: menu item or combo; modifier kind: option */
  target_type: 'menu_item' | 'combo' | 'modifier_option';
  target_id: string;
  name: string;
  score: number;
}

export interface MappingCoverage {
  branch_id: string | null;
  catalog_total: number;
  mapped: number;
  catalog_unmapped: CatalogEntry[];
  broken: MenuMappingView[];
  /* active items / combos sold but not mapped to anything on the platform */
  system_not_on_platform: {
    target_type: 'menu_item' | 'combo';
    id: string;
    name: string;
  }[];
}
