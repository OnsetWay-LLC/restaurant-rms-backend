import type { SalesChannel } from './menu-config.types';

export type CategoryStatus = 'active' | 'inactive';
export type ItemStatus = 'draft' | 'active' | 'inactive' | 'archived';

export const ITEM_STATUSES: ItemStatus[] = [
  'draft',
  'active',
  'inactive',
  'archived',
];

/*
 * Frontend issue 2.3 — fixed list; the frontend translates it.
 */
export const ALLERGENS = [
  'gluten',
  'dairy',
  'eggs',
  'nuts',
  'peanuts',
  'fish',
  'shellfish',
  'soy',
  'sesame',
  'mustard',
  'celery',
  'sulphites',
] as const;

export type Allergen = (typeof ALLERGENS)[number];

/*
 * { language: text } in the menu languages (first one always filled).
 */
export type Translations = Record<string, string>;

export interface MenuCategory {
  id: string;
  branch_id: string | null;
  parent_category_id: string | null;
  name: string;
  names: Translations;
  image_url?: string | null;
  has_image?: boolean;
  level: number;
  sort_order: number;
  status: CategoryStatus;
  tax_group_code: string | null;
  created_by: string | null;
  updated_by: string | null;
  created_at: Date;
  updated_at: Date | null;
}

export interface MenuCategoryNode extends MenuCategory {
  item_count: number;
  children: MenuCategoryNode[];
}

export interface MenuItem {
  id: string;
  branch_id: string | null;
  category_id: string;
  name: string;
  names: Translations;
  description: string | null;
  descriptions: Translations;
  sku: string | null;
  base_price: string;
  calories: number | null;
  allergens: Allergen[];
  is_open_price: boolean;
  min_amount: string | null;
  max_amount: string | null;
  default_tax_group_code: string | null;
  status: ItemStatus;
  sort_order: number;
  is_featured: boolean;
  badge_label: string | null;
  /*
   * { language: text } up to 40 characters; `badge_label` = the first
   * language.
   */
  badge_labels: Translations;
  /*
   * Sales channels the item is sold on (default: all six).
   */
  channels: SalesChannel[];
  /*
   * "Build your plate" dish type (null = a normal item).
   */
  builder: string | null;
  /* E5: how a builder item is drawn on its card: 'exploded' (default for builder items) | 'photo' | null */
  builder_cover: string | null;
  image_path: string | null;
  image_mime: string | null;
  archived_at: Date | null;
  created_by: string | null;
  updated_by: string | null;
  created_at: Date;
  updated_at: Date | null;
}

export interface MenuItemView extends Omit<
  MenuItem,
  'image_path' | 'image_mime'
> {
  category_name: string;
  category_names: Translations;
  has_image: boolean;
  image_url: string | null;
}

/*
 * 2.2 — the item gallery; the primary image is the item image_url.
 */
export interface ItemImage {
  id: string;
  item_id: string;
  image_path: string;
  image_mime: string;
  image_url: string;
  sort_order: number;
  is_primary: boolean;
  created_at: Date;
  /* E11: the original (private), the edit steps, the shown size and the WebP variants */
  has_original?: boolean;
  original_url?: string | null;
  edit?: Record<string, unknown> | null;
  width?: number | null;
  height?: number | null;
  variants?: Record<
    string,
    { url: string; width: number; height: number }
  > | null;
}

/* the stored form of ItemImage (paths, not links) */
export interface ItemImageRow extends ItemImage {
  original_path: string | null;
  original_mime: string | null;
  variants_raw: Record<
    string,
    { path: string; width: number; height: number }
  > | null;
}

export interface ItemBarcode {
  id: string;
  item_id: string;
  barcode: string;
  barcode_type: string;
  is_primary: boolean;
  created_at: Date;
}

export interface ModifierGroup {
  id: string;
  name: string;
  names: Translations;
  /*
   * 2.12 — items linked to the group (list endpoint).
   */
  item_count?: number;
  min_select: number;
  max_select: number;
  is_required: boolean;
  status: CategoryStatus;
  created_by: string | null;
  updated_by: string | null;
  created_at: Date;
  updated_at: Date | null;
}

export interface ModifierOption {
  id: string;
  modifier_group_id: string;
  name: string;
  names: Translations;
  price_delta: string;
  /*
   * 2.11 — pre-selected on the POS.
   */
  is_default: boolean;
  sort_order: number;
  status: CategoryStatus;
  /*
   * The dish layer this option adds (builder items): a ready-made art
   * key defined by the frontend, how many times it repeats (1-5) and
   * an uploaded layer image link.
   */
  layer_art: string | null;
  layer_count: number | null;
  layer_image_url: string | null;
  created_at: Date;
  updated_at: Date | null;
}

export interface OptionBranchOverride {
  id: string;
  modifier_option_id: string;
  branch_id: string;
  reason: string | null;
  expires_at: Date | null;
  created_by: string | null;
  created_at: Date;
}

export interface ModifierOptionView extends ModifierOption {
  branch_overrides: OptionBranchOverride[];
}

export interface ModifierGroupView extends ModifierGroup {
  options: ModifierOptionView[];
}

export interface ItemModifierLink {
  id: string;
  item_id: string;
  modifier_group_id: string;
  display_order: number;
}

export interface MenuItemDetail extends MenuItemView {
  /*
   * 0.2 — price in every other currency used by the branches.
   */
  base_currency: string;
  currency_prices: Record<string, string>;
  /* 2.2 — the gallery (primary first) */
  images: ItemImage[];
  barcodes: ItemBarcode[];
  modifier_groups: (ModifierGroupView & {
    link_id: string;
    display_order: number;
  })[];
  warnings: string[];
}

/*
 * Multer file (memory storage).
 */
export interface UploadedImage {
  originalname: string;
  mimetype: string;
  size: number;
  buffer: Buffer;
}
