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

export class IngredientDto {
  @IsUUID()
  inventory_item_id!: string;

  /* net quantity actually used in the dish */
  @IsNumber({ maxDecimalPlaces: 6 })
  @Min(0.000001)
  @Max(100000000)
  net_qty!: number;

  @IsUUID()
  uom_id!: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(99.99)
  shrinkage_pct?: number;

  @IsOptional()
  @IsBoolean()
  is_optional?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  sort_order?: number;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  notes?: string;
}

export class UpdateIngredientDto {
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 6 })
  @Min(0.000001)
  @Max(100000000)
  net_qty?: number;

  @IsOptional()
  @IsUUID()
  uom_id?: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(99.99)
  shrinkage_pct?: number;

  @IsOptional()
  @IsBoolean()
  is_optional?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  sort_order?: number;

  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsString()
  @MaxLength(300)
  notes?: string | null;
}

/*
 * PATCH /recipes/:id/versions/:versionId (draft only).
 */
export class UpdateVersionDto {
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  @Max(100000000)
  yield_qty?: number;

  @IsOptional()
  @IsUUID()
  yield_uom_id?: string;

  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(1000)
  expected_yield_pct?: number | null;

  /* batch input / real output, both in the yield unit (FR-RCP-002) */
  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  total_input_qty?: number | null;

  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  total_output_qty?: number | null;

  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsString()
  @MaxLength(2000)
  notes?: string | null;
}

export class CreateRecipeDto {
  @IsIn(['menu', 'prep'])
  recipe_type!: 'menu' | 'prep';

  @IsString()
  @IsNotEmpty()
  @MaxLength(150)
  name!: string;

  /* recipe_type = menu */
  @IsOptional()
  @IsUUID()
  menu_item_id?: string;

  /* recipe_type = prep: the inventory item the batch produces */
  @IsOptional()
  @IsUUID()
  output_item_id?: string;

  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  @Max(100000000)
  yield_qty!: number;

  @IsUUID()
  yield_uom_id!: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(1000)
  expected_yield_pct?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  total_input_qty?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  total_output_qty?: number;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  notes?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => IngredientDto)
  ingredients?: IngredientDto[];
}

export class UpdateRecipeDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(150)
  name!: string;
}

export class ListRecipesQueryDto {
  @IsOptional()
  @IsIn(['menu', 'prep'])
  recipe_type?: 'menu' | 'prep';

  @IsOptional()
  @IsIn(['draft', 'active', 'archived'])
  status?: 'draft' | 'active' | 'archived';

  @IsOptional()
  @IsUUID()
  menu_item_id?: string;

  /* a branch id, or "head_office" for the restaurant-wide recipes */
  @IsOptional()
  @ValidateIf((_dto, value) => value !== 'head_office')
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;
}

export class IngredientOptionsQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;
}

export class RejectVersionDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(1000)
  reason!: string;
}

export class BranchCopyDto {
  @IsUUID()
  branch_id!: string;
}
