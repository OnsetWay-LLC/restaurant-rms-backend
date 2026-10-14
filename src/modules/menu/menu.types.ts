export type CategoryStatus = 'active' | 'inactive';
export type ItemStatus = 'draft' | 'active' | 'inactive' | 'archived';

export const ITEM_STATUSES: ItemStatus[] = [
  'draft',
  'active',
  'inactive',
  'archived',
];

export interface MenuCategory {
  id: string;
  branch_id: string | null;
  parent_category_id: string | null;
  name: string;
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
  description: string | null;
  sku: string | null;
  base_price: string;
  is_open_price: boolean;
  min_amount: string | null;
  max_amount: string | null;
  default_tax_group_code: string | null;
  status: ItemStatus;
  sort_order: number;
  is_featured: boolean;
  badge_label: string | null;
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
  has_image: boolean;
  image_url: string | null;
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
  price_delta: string;
  sort_order: number;
  status: CategoryStatus;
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
