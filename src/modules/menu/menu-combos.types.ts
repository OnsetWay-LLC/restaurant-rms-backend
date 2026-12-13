import type { BuilderTemplate } from './menu-builder';
import type {
  IncludedEntry,
  PresetModifier,
  SlotMode,
} from './menu-combo-meals';
import type { SalesChannel } from './menu-config.types';
import type { Allergen, ItemStatus, Translations } from './menu.types';

export interface Combo {
  id: string;
  branch_id: string | null;
  category_id: string | null;
  name: string;
  names: Translations;
  description: string | null;
  descriptions: Translations;
  /*
   * 2.15 — combos have what items have.
   */
  sku: string | null;
  calories: number | null;
  allergens: Allergen[];
  has_image?: boolean;
  image_url?: string | null;
  image_path?: string | null;
  image_mime?: string | null;
  base_price: string;
  default_tax_group_code: string | null;
  status: ItemStatus;
  sort_order: number;
  is_featured: boolean;
  badge_label: string | null;
  badge_labels: Translations;
  channels: SalesChannel[];
  archived_at: Date | null;
  created_by: string | null;
  updated_by: string | null;
  created_at: Date;
  updated_at: Date | null;
}

export interface ComboSlot {
  id: string;
  combo_id: string;
  name: string;
  names: Translations;
  min_select: number;
  max_select: number;
  sort_order: number;
  /* E6: v2 (null = the old min/max rule) */
  mode: SlotMode | null;
  included: IncludedEntry[];
  max_extra: number;
}

export interface ComboSlotItem {
  id: string;
  combo_slot_id: string;
  item_id: string;
  item_name: string;
  item_names: Translations;
  item_status: ItemStatus;
  price_delta: string;
  sort_order: number;
  /* E6 */
  choice_id: string;
  preset_modifiers: PresetModifier[];
  extra_price: string | null;
}

export interface ComboBarcode {
  id: string;
  combo_id: string;
  barcode: string;
  barcode_type: string;
  is_primary: boolean;
  created_at: Date;
}

export interface ComboDetail extends Combo {
  base_currency: string;
  currency_prices: Record<string, string>;
  barcodes: ComboBarcode[];
  slots: (ComboSlot & { items: ComboSlotItem[] })[];
}

export interface BranchMenuModifierOption {
  id: string;
  name: string;
  names: Translations;
  price_delta: string;
  is_default: boolean;
  sort_order: number;
  layer_art: string | null;
  layer_count: number | null;
  layer_image_url: string | null;
}

export interface BranchMenuModifierGroup {
  id: string;
  name: string;
  names: Translations;
  min_select: number;
  max_select: number;
  is_required: boolean;
  display_order: number;
  options: BranchMenuModifierOption[];
}

export interface BranchMenuItem {
  id: string;
  name: string;
  names: Translations;
  description: string | null;
  descriptions: Translations;
  sku: string | null;
  calories: number | null;
  allergens: Allergen[];
  sort_order: number;
  is_featured: boolean;
  badge_label: string | null;
  badge_labels: Translations;
  builder: string | null;
  /* E2: the "build your order" template of the item in this branch (null = none) */
  builder_template: BuilderTemplate | null;
  builder_cover: string | null;
  has_image: boolean;
  image_url: string | null;
  /* E11: WebP variants of the primary image (null = none made) */
  image_variants?: Record<
    string,
    { url: string; width: number; height: number }
  > | null;
  /* A5: every gallery link, primary first */
  images: string[];
  is_open_price: boolean;
  price: string | null;
  min_amount: string | null;
  max_amount: string | null;
  price_source: string;
  tax_group_code: string | null;
  available: boolean;
  unavailable_reason: string | null;
  modifier_groups: BranchMenuModifierGroup[];
}

export interface BranchMenuCategory {
  id: string;
  name: string;
  names: Translations;
  has_image: boolean;
  image_url: string | null;
  level: number;
  sort_order: number;
  items: BranchMenuItem[];
  children: BranchMenuCategory[];
}

export interface BranchMenuCombo {
  id: string;
  name: string;
  names: Translations;
  description: string | null;
  descriptions: Translations;
  category_id: string | null;
  sku: string | null;
  calories: number | null;
  allergens: Allergen[];
  has_image: boolean;
  image_url: string | null;
  base_price: string;
  /*
   * Same order as items: branch override > channel / currency price >
   * base price; null + price_source "missing" = no price in the branch
   * currency (then not available).
   */
  price: string | null;
  price_source: string;
  tax_group_code: string | null;
  sort_order: number;
  is_featured: boolean;
  badge_label: string | null;
  badge_labels: Translations;
  available: boolean;
  unavailable_reason: string | null;
  slots: {
    id: string;
    name: string;
    names: Translations;
    min_select: number;
    max_select: number;
    /* E7: meals v2 */
    mode: SlotMode | null;
    included: IncludedEntry[];
    max_extra: number;
    items: {
      item_id: string;
      choice_id: string;
      name: string;
      names: Translations;
      price_delta: string;
      preset_modifiers: PresetModifier[];
      extra_price: string | null;
      available: boolean;
      /*
       * 2.16 — the item keeps its own modifiers and their prices.
       */
      modifier_groups: BranchMenuModifierGroup[];
    }[];
  }[];
}

export interface BranchMenu {
  branch_id: string;
  channel: string;
  currency_code: string;
  menu_languages: string[];
  menu_version: number;
  /* E2: the "build your order" feature is on in this branch (published identity) */
  builder_enabled: boolean;
  local_time: string;
  local_day_of_week: number;
  categories: BranchMenuCategory[];
  combos: BranchMenuCombo[];
}
