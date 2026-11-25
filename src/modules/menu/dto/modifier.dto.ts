import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

export class ModifierOptionDto {
  /*
   * 0.1 — `name` (= the first menu language) or `names`.
   */
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @IsObject()
  names?: Record<string, string | null>;

  /*
   * 2.11 — pre-selected on the POS (at most max_select per group).
   */
  @IsOptional()
  @IsBoolean()
  is_default?: boolean;

  /*
   * Positive, negative or zero (FR-MNU-003).
   */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(-10000000)
  @Max(10000000)
  price_delta?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  sort_order?: number;

  /*
   * Builder items: the layer this option adds. layer_art is a key of
   * the frontend art (not checked here); layer_count 1-5; null clears.
   * layer_image_url is read-only (POST / DELETE
   * /menu/modifier-options/:id/layer-image); it is accepted and
   * ignored when echoed back.
   */
  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsString()
  @MaxLength(40)
  layer_art?: string | null;

  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsInt()
  @Min(1)
  @Max(5)
  layer_count?: number | null;

  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsString()
  layer_image_url?: string | null;
}

export class CreateModifierGroupDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @IsObject()
  names?: Record<string, string | null>;

  @IsInt()
  @Min(0)
  @Max(50)
  min_select!: number;

  @IsInt()
  @Min(1)
  @Max(50)
  max_select!: number;

  @IsOptional()
  @IsBoolean()
  is_required?: boolean;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => ModifierOptionDto)
  options?: ModifierOptionDto[];
}

export class UpdateModifierGroupDto {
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
  @Max(50)
  min_select?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(50)
  max_select?: number;

  @IsOptional()
  @IsBoolean()
  is_required?: boolean;

  @IsOptional()
  @IsIn(['active', 'inactive'])
  status?: 'active' | 'inactive';
}

export class UpdateModifierOptionDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @IsObject()
  names?: Record<string, string | null>;

  @IsOptional()
  @IsBoolean()
  is_default?: boolean;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(-10000000)
  @Max(10000000)
  price_delta?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  sort_order?: number;

  @IsOptional()
  @IsIn(['active', 'inactive'])
  status?: 'active' | 'inactive';

  /*
   * Builder items: the layer this option adds. layer_art is a key of
   * the frontend art (not checked here); layer_count 1-5; null clears.
   * layer_image_url is read-only (POST / DELETE
   * /menu/modifier-options/:id/layer-image); it is accepted and
   * ignored when echoed back.
   */
  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsString()
  @MaxLength(40)
  layer_art?: string | null;

  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsInt()
  @Min(1)
  @Max(5)
  layer_count?: number | null;

  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsString()
  layer_image_url?: string | null;
}

export class BranchOverrideDto {
  @IsUUID()
  branch_id!: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;

  @IsOptional()
  @IsDateString()
  expires_at?: string;
}

export class LinkModifierGroupDto {
  @IsUUID()
  modifier_group_id!: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  display_order?: number;
}

export class ListModifierOverridesQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsIn(['true', 'false'])
  include_expired?: 'true' | 'false';
}

export class ListModifierGroupsQueryDto {
  @IsOptional()
  @IsIn(['true', 'false'])
  include_inactive?: 'true' | 'false';
}
