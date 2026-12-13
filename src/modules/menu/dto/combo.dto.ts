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
  ValidateNested,
} from 'class-validator';

import { SLOT_MODES } from '../menu-combo-meals';
import type { SlotMode } from '../menu-combo-meals';
import { SALES_CHANNELS } from '../menu-config.types';
import type { SalesChannel } from '../menu-config.types';
import { ALLERGENS, ITEM_STATUSES } from '../menu.types';
import type { Allergen, ItemStatus } from '../menu.types';

const CHOICE_ID = /^[A-Za-z0-9._-]{1,60}$/;
const SKU = /^[A-Za-z0-9._\-/]{1,60}$/;

export class PresetModifierDto {
  @IsUUID()
  group_id!: string;

  @IsUUID()
  option_id!: string;
}

export class IncludedChoiceDto {
  @IsString()
  @Matches(CHOICE_ID)
  choice_id!: string;

  @IsInt()
  @Min(1)
  @Max(99)
  quantity!: number;
}

export class ComboSlotItemDto {
  @IsUUID()
  item_id!: string;

  /* E6: absent = item_id */
  @IsOptional()
  @IsString()
  @Matches(CHOICE_ID)
  choice_id?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(30)
  @ValidateNested({ each: true })
  @Type(() => PresetModifierDto)
  preset_modifiers?: PresetModifierDto[];

  /* null = this choice cannot be taken as an extra */
  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  @Max(10000000)
  extra_price?: number | null;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(-10000000)
  @Max(10000000)
  price_delta?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  sort_order?: number;
}

export class ComboSlotDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @IsObject()
  names?: Record<string, string | null>;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(20)
  min_select?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(20)
  max_select?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  sort_order?: number;

  /* E6: meals v2. null / absent = the old min_select / max_select rule */
  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsIn(SLOT_MODES)
  mode?: SlotMode | null;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => IncludedChoiceDto)
  included?: IncludedChoiceDto[];

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(20)
  max_extra?: number;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => ComboSlotItemDto)
  items?: ComboSlotItemDto[];
}

export class CreateComboDto {
  /*
   * 0.1 — `name` (= the first menu language) or `names`.
   */
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(150)
  name?: string;

  @IsOptional()
  @IsObject()
  names?: Record<string, string | null>;

  @IsOptional()
  @IsObject()
  descriptions?: Record<string, string | null>;

  /*
   * 0.2 — { "SAR": 30 }; required for every other branch currency
   * before the combo is active. null removes one.
   */
  @IsOptional()
  @IsObject()
  currency_prices?: Record<string, number | null>;

  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @Matches(SKU, {
    message: 'sku may contain letters, digits and . _ - / (max 60)',
  })
  sku?: string | null;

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

  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  @Max(10000000)
  base_price!: number;

  @IsOptional()
  @IsUUID()
  category_id?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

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

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => ComboSlotDto)
  slots?: ComboSlotDto[];
}

export class UpdateComboDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(150)
  name?: string;

  @IsOptional()
  @IsObject()
  names?: Record<string, string | null>;

  @IsOptional()
  @IsObject()
  descriptions?: Record<string, string | null>;

  /*
   * 0.2 — { "SAR": 30 }; required for every other branch currency
   * before the combo is active. null removes one.
   */
  @IsOptional()
  @IsObject()
  currency_prices?: Record<string, number | null>;

  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @Matches(SKU, {
    message: 'sku may contain letters, digits and . _ - / (max 60)',
  })
  sku?: string | null;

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
  @ValidateIf((_dto, value) => value !== null)
  @IsString()
  @MaxLength(500)
  description?: string | null;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  @Max(10000000)
  base_price?: number;

  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsUUID()
  category_id?: string | null;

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
}

export class UpdateComboSlotDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @IsObject()
  names?: Record<string, string | null>;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(20)
  min_select?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(20)
  max_select?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  sort_order?: number;

  /* E6: meals v2. null / absent = the old min_select / max_select rule */
  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsIn(SLOT_MODES)
  mode?: SlotMode | null;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => IncludedChoiceDto)
  included?: IncludedChoiceDto[];

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(20)
  max_extra?: number;
}

export class UpdateComboChoiceDto {
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(-10000000)
  @Max(10000000)
  price_delta?: number;

  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  @Max(10000000)
  extra_price?: number | null;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(30)
  @ValidateNested({ each: true })
  @Type(() => PresetModifierDto)
  preset_modifiers?: PresetModifierDto[];

  @IsOptional()
  @IsInt()
  @Min(0)
  sort_order?: number;
}

export class RemoveChoiceQueryDto {
  @IsOptional()
  @IsString()
  @Matches(CHOICE_ID)
  choice_id?: string;
}

export class ListCombosQueryDto {
  @IsOptional()
  @IsIn(ITEM_STATUSES)
  status?: ItemStatus;

  @IsOptional()
  @IsUUID()
  branch_id?: string;
}

export class BranchMenuQueryDto {
  @IsUUID()
  branch_id!: string;

  @IsIn(SALES_CHANNELS)
  channel!: SalesChannel;

  /*
   * false = only what can be sold now.
   */
  @IsOptional()
  @IsIn(['true', 'false'])
  include_unavailable?: 'true' | 'false';
}
