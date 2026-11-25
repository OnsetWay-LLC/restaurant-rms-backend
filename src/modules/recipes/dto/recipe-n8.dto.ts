import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

import { ALLERGENS } from '../../menu/menu.types';
import type { Allergen } from '../../menu/menu.types';

export class SetRecipeAllergensDto {
  /* the reviewed list (replaces the derived one for this version) */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsIn(ALLERGENS, { each: true })
  allergens?: Allergen[];

  @IsOptional() @IsString() @MaxLength(500) reason?: string;

  /* go back to the automatic derivation: needs confirm_revert = true as well */
  @IsOptional() @IsBoolean() revert_to_auto?: boolean;
  @IsOptional() @IsBoolean() confirm_revert?: boolean;

  /* default: the current approved version */
  @IsOptional() @IsUUID() version_id?: string;
}

export class NutritionValuesDto {
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0)
  @Max(100000)
  calories?: number;
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0)
  @Max(100000)
  protein_g?: number;
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0)
  @Max(100000)
  carbs_g?: number;
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0)
  @Max(100000)
  fat_g?: number;
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0)
  @Max(1000000)
  sodium_mg?: number;
}

export class SetRecipeNutritionDto extends NutritionValuesDto {
  /* per portion (one yield unit); manual values are never overwritten by the computation */
  @IsOptional() @IsBoolean() revert_to_computed?: boolean;
  @IsOptional() @IsUUID() version_id?: string;
}

export class SetItemAllergenDataDto {
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsIn(ALLERGENS, { each: true })
  allergens?: Allergen[];

  /* nutrition of ref_qty (in the item base unit), e.g. base unit kg -> ref_qty 0.1 and the values of 100 g */
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 6 })
  @Min(0.000001)
  @Max(1000000)
  ref_qty?: number;
  @IsOptional()
  @ValidateNested()
  @Type(() => NutritionValuesDto)
  nutrition?: NutritionValuesDto;
}

export class MatrixQueryDto {
  @IsOptional() @IsIn(['menu', 'prep']) recipe_type?: 'menu' | 'prep';
  @IsOptional() @IsString() @MaxLength(100) search?: string;
}

export class ExportQueryDto {
  @IsOptional() @IsIn(['csv', 'json']) format?: 'csv' | 'json';
  @IsOptional() @IsIn(['menu', 'prep']) recipe_type?: 'menu' | 'prep';
  /* comma separated recipe ids; default = every active recipe */
  @IsOptional() @IsString() @MaxLength(4000) ids?: string;
}

export class ImportQueryDto {
  /* true = validate only, nothing is created */
  @IsOptional() @IsIn(['true', 'false']) dry_run?: string;
}

export class ImportRecipesBodyDto {
  @IsIn(['csv', 'json'])
  format!: 'csv' | 'json';

  /* the file text (csv) or the JSON document produced by the export */
  @IsString()
  @MaxLength(5000000)
  content!: string;
}
