import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsDateString,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';

import {
  MARKUP_MODES,
  PRICE_LIST_KINDS,
  PRICE_LIST_STATUSES,
} from '../price-lists.types';
import type {
  MarkupMode,
  PriceListKind,
  PriceListStatus,
} from '../price-lists.types';

export class CreatePriceListDto {
  /* empty = the head-office list (all branches without their own list) */
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(150)
  name!: string;

  @IsIn(MARKUP_MODES)
  markup_mode!: MarkupMode;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(-100)
  @Max(1000)
  markup_percent?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(-1000000)
  @Max(1000000)
  markup_amount?: number;

  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  rounding_step?: number | null;

  /* head-office list only; a branch list uses the branch currency */
  @IsOptional()
  @Matches(/^[A-Z]{3}$/)
  currency_code?: string;

  @IsOptional()
  @IsDateString()
  effective_from?: string;
}

export class UpdatePriceListDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(150)
  name?: string;

  @IsOptional()
  @IsIn(MARKUP_MODES)
  markup_mode?: MarkupMode;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(-100)
  @Max(1000)
  markup_percent?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(-1000000)
  @Max(1000000)
  markup_amount?: number;

  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  rounding_step?: number | null;

  @IsOptional()
  @IsDateString()
  effective_from?: string;
}

export class ListPriceListsQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsIn(PRICE_LIST_STATUSES)
  status?: PriceListStatus;
}

export class ListPriceListItemsQueryDto {
  @IsOptional()
  @IsIn(PRICE_LIST_KINDS)
  kind?: PriceListKind;

  @IsOptional()
  @IsIn(['true', 'false'])
  overridden?: 'true' | 'false';

  @IsOptional()
  @IsIn(['true', 'false'])
  orphaned?: 'true' | 'false';

  @IsOptional()
  @IsIn(['true', 'false'])
  below_base?: 'true' | 'false';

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
  @Max(500)
  limit?: number;
}

export class PublishPriceListDto {
  /* FR-DLV-012: a platform price below the restaurant price is allowed
     (e.g. a promotion) only when confirmed */
  @IsOptional()
  @IsBoolean()
  confirm_below_base?: boolean;
}

export class OverridePriceDto {
  /* null = back to the generated price; < 0 for modifier options only */
  @ValidateIf((_dto, value) => value !== null)
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(-1000000)
  price!: number | null;
}
