import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';

import { ITEM_BUILDERS } from '../menu-extras.helpers';
import { ALLERGENS, ITEM_STATUSES } from '../menu.types';
import type { Allergen, ItemStatus } from '../menu.types';

const SKU = /^[A-Za-z0-9._\-/]{1,60}$/;

export class CreateItemDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(150)
  name?: string;

  /*
   * 0.1 — { "ar": "...", "en": "..." } in the menu languages. `name` is
   * still accepted (= the first language); one of the two is required.
   */
  @IsOptional()
  @IsObject()
  names?: Record<string, string | null>;

  @IsOptional()
  @IsObject()
  descriptions?: Record<string, string | null>;

  /*
   * 0.2 — { "SAR": 25.5 } a price in every other currency used by the
   * branches (required before the item is active). null removes one.
   */
  @IsOptional()
  @IsObject()
  currency_prices?: Record<string, number | null>;

  /*
   * 2.3
   */
  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsInt()
  @Min(0)
  @Max(20000)
  calories?: number | null;

  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(ALLERGENS.length)
  @IsIn(ALLERGENS, { each: true })
  allergens?: Allergen[];

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  @IsUUID()
  category_id!: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @Matches(SKU, {
    message: 'sku may contain letters, digits and . _ - / (max 60)',
  })
  sku?: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  @Max(10000000)
  base_price?: number;

  @IsOptional()
  @IsBoolean()
  is_open_price?: boolean;

  @ValidateIf(
    (dto: CreateItemDto) =>
      dto.is_open_price === true || dto.min_amount !== undefined,
  )
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  min_amount?: number;

  @ValidateIf(
    (dto: CreateItemDto) =>
      dto.is_open_price === true || dto.max_amount !== undefined,
  )
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  max_amount?: number;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  default_tax_group_code?: string;

  @IsOptional()
  @IsIn(ITEM_STATUSES)
  status?: ItemStatus;

  @IsOptional()
  @IsInt()
  @Min(0)
  sort_order?: number;

  @IsOptional()
  @IsBoolean()
  is_featured?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  badge_label?: string;

  /*
   * Sales channels (default: all six; at least one). Checked by the
   * service: 422 CHANNELS_REQUIRED / INVALID_CHANNEL.
   */
  @IsOptional()
  @IsArray()
  channels?: string[] | null;

  /*
   * { "ar": "...", "en": "..." } up to 40 characters per language, same
   * rules as `names`; `badge_label` = the first language.
   */
  @IsOptional()
  @IsObject()
  badge_labels?: Record<string, string | null>;

  /*
   * "Build your plate" dish type; null = a normal item.
   */
  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsIn(ITEM_BUILDERS)
  builder?: string | null;

  /* E5: 'exploded' | 'photo' | null (default 'exploded' for a builder item) */
  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsIn(['exploded', 'photo'])
  builder_cover?: string | null;
}

export class UpdateItemDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(150)
  name?: string;

  /*
   * 0.1 — { "ar": "...", "en": "..." } in the menu languages. `name` is
   * still accepted (= the first language); one of the two is required.
   */
  @IsOptional()
  @IsObject()
  names?: Record<string, string | null>;

  @IsOptional()
  @IsObject()
  descriptions?: Record<string, string | null>;

  /*
   * 0.2 — { "SAR": 25.5 } a price in every other currency used by the
   * branches (required before the item is active). null removes one.
   */
  @IsOptional()
  @IsObject()
  currency_prices?: Record<string, number | null>;

  /*
   * 2.3
   */
  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsInt()
  @Min(0)
  @Max(20000)
  calories?: number | null;

  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(ALLERGENS.length)
  @IsIn(ALLERGENS, { each: true })
  allergens?: Allergen[];

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string | null;

  @IsOptional()
  @IsUUID()
  category_id?: string;

  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @Matches(SKU, {
    message: 'sku may contain letters, digits and . _ - / (max 60)',
  })
  sku?: string | null;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  @Max(10000000)
  base_price?: number;

  @IsOptional()
  @IsBoolean()
  is_open_price?: boolean;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  min_amount?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  max_amount?: number;

  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsString()
  @MaxLength(40)
  default_tax_group_code?: string | null;

  @IsOptional()
  @IsIn(ITEM_STATUSES)
  status?: ItemStatus;

  @IsOptional()
  @IsInt()
  @Min(0)
  sort_order?: number;

  @IsOptional()
  @IsBoolean()
  is_featured?: boolean;

  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsString()
  @MaxLength(40)
  badge_label?: string | null;

  /*
   * Sales channels (default: all six; at least one). Checked by the
   * service: 422 CHANNELS_REQUIRED / INVALID_CHANNEL.
   */
  @IsOptional()
  @IsArray()
  channels?: string[] | null;

  /*
   * { "ar": "...", "en": "..." } up to 40 characters per language, same
   * rules as `names`; `badge_label` = the first language.
   */
  @IsOptional()
  @IsObject()
  badge_labels?: Record<string, string | null>;

  /*
   * "Build your plate" dish type; null = a normal item.
   */
  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsIn(ITEM_BUILDERS)
  builder?: string | null;

  /* E5: 'exploded' | 'photo' | null (default 'exploded' for a builder item) */
  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsIn(['exploded', 'photo'])
  builder_cover?: string | null;
}

export class ListItemsQueryDto {
  @IsOptional()
  @IsUUID()
  category_id?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsIn(ITEM_STATUSES)
  status?: ItemStatus;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;
}

export class AddBarcodeDto {
  @IsString()
  @Matches(/^[A-Za-z0-9\-.]{3,60}$/, {
    message: 'barcode must be 3–60 letters / digits',
  })
  barcode!: string;

  @IsOptional()
  @IsIn(['ean13', 'ean8', 'upc', 'code128', 'qr', 'other'])
  barcode_type?: string;

  @IsOptional()
  @IsBoolean()
  is_primary?: boolean;
}

export class LookupQueryDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(60)
  barcode!: string;
}

/*
 * X4 — GET /menu/lookup?barcode=&branch_id=&channel=
 * branch_id / channel are optional: with a branch the answer carries the
 * prices, tax groups and the 86 / availability state of that branch.
 */
export class ScanQueryDto extends LookupQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  channel?: string;
}

/*
 * 2.2 — PATCH /menu/items/:id/images/:imageId
 */
export class UpdateItemImageDto {
  @IsOptional()
  @IsInt()
  @Min(0)
  sort_order?: number;

  /* true makes it the primary image (the item image_url) */
  @IsOptional()
  @IsBoolean()
  is_primary?: boolean;
}
