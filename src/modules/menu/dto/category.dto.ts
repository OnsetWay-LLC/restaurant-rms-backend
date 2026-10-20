import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

export class CreateCategoryDto {
  /*
   * 0.1 — `name` (= the first menu language) or `names`
   * { "ar": "...", "en": "..." }; the first language is required.
   */
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @IsObject()
  names?: Record<string, string | null>;

  @IsOptional()
  @IsUUID()
  parent_category_id?: string;

  /*
   * Omitted = the whole restaurant.
   */
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  sort_order?: number;

  /*
   * An active tax group (GET /tax/groups). Items without their own
   * group use it (sub-categories use the nearest parent's).
   */
  @IsOptional()
  @IsString()
  @MaxLength(40)
  tax_group_code?: string;
}

export class UpdateCategoryDto {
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
  sort_order?: number;

  @IsOptional()
  @IsIn(['active', 'inactive'])
  status?: 'active' | 'inactive';

  /*
   * null clears it.
   */
  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsString()
  @MaxLength(40)
  tax_group_code?: string | null;
}

export class SortEntryDto {
  @IsUUID()
  id!: string;

  @IsInt()
  @Min(0)
  sort_order!: number;
}

export class ReorderDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => SortEntryDto)
  items!: SortEntryDto[];
}

export class ListCategoriesQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsIn(['true', 'false'])
  include_inactive?: 'true' | 'false';
}
