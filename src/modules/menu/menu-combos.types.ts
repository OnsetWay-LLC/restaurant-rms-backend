import type { ItemStatus } from './menu.types';

export interface Combo {
  id: string;
  branch_id: string | null;
  category_id: string | null;
  name: string;
  description: string | null;
  base_price: string;
  default_tax_group_code: string | null;
  status: ItemStatus;
  sort_order: number;
  is_featured: boolean;
  badge_label: string | null;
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
  min_select: number;
  max_select: number;
  sort_order: number;
}

export interface ComboSlotItem {
  id: string;
  combo_slot_id: string;
  item_id: string;
  item_name: string;
  item_status: ItemStatus;
  price_delta: string;
  sort_order: number;
}

export interface ComboDetail extends Combo {
  slots: (ComboSlot & { items: ComboSlotItem[] })[];
}

export interface BranchMenuModifierOption {
  id: string;
  name: string;
  price_delta: string;
  sort_order: number;
}

export interface BranchMenuModifierGroup {
  id: string;
  name: string;
  min_select: number;
  max_select: number;
  is_required: boolean;
  display_order: number;
  options: BranchMenuModifierOption[];
}

export interface BranchMenuItem {
  id: string;
  name: string;
  description: string | null;
  sku: string | null;
  sort_order: number;
  is_featured: boolean;
  badge_label: string | null;
  has_image: boolean;
  image_url: string | null;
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
  level: number;
  sort_order: number;
  items: BranchMenuItem[];
  children: BranchMenuCategory[];
}

export interface BranchMenuCombo {
  id: string;
  name: string;
  description: string | null;
  category_id: string | null;
  base_price: string;
  tax_group_code: string | null;
  sort_order: number;
  is_featured: boolean;
  badge_label: string | null;
  available: boolean;
  slots: {
    id: string;
    name: string;
    min_select: number;
    max_select: number;
    items: {
      item_id: string;
      name: string;
      price_delta: string;
      available: boolean;
    }[];
  }[];
}

export interface BranchMenu {
  branch_id: string;
  channel: string;
  local_time: string;
  local_day_of_week: number;
  categories: BranchMenuCategory[];
  combos: BranchMenuCombo[];
}
