import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

import { SALES_CHANNELS } from '../menu-config.types';
import type { SalesChannel } from '../menu-config.types';
import { ITEM_STATUSES } from '../menu.types';
import type { ItemStatus } from '../menu.types';

export class ComboSlotItemDto {
  @IsUUID()
  item_id!: string;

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
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name!: string;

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

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => ComboSlotItemDto)
  items?: ComboSlotItemDto[];
}

export class CreateComboDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(150)
  name!: string;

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
}

export class UpdateComboSlotDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name?: string;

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
