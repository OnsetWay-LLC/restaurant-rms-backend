import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  ValidateNested,
} from 'class-validator';

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/* PUT /accounting/tax-setup/return-classes */
export class ReturnClassItemDto {
  @IsString()
  @Matches(/^[A-Z0-9_]+$/)
  @MaxLength(40)
  tax_group_code!: string;

  /* null removes the mapping (the group is reported by its treatment) */
  @IsOptional()
  @IsIn(['standard', 'zero_rated', 'export', 'non_taxable', 'exempt'])
  return_class?:
    'standard' | 'zero_rated' | 'export' | 'non_taxable' | 'exempt' | null;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  note?: string;
}

export class SetReturnClassesDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => ReturnClassItemDto)
  items!: ReturnClassItemDto[];
}

export class SpecialGroupDto {
  @IsString()
  @Matches(/^[A-Z0-9_]+$/)
  @MaxLength(40)
  code!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  name_ar!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  name_en!: string;

  @IsIn(['ad_valorem', 'specific'])
  calc_method!: 'ad_valorem' | 'specific';

  /* specific rates only: the unit the amount is per (kg, litre, piece ...) */
  @IsOptional()
  @IsString()
  @MaxLength(20)
  unit?: string;

  @IsOptional()
  @IsString()
  @Matches(/^[A-Z]{2}$/)
  country_code?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;

  /* the first rate (percent for ad valorem, amount per unit for specific) */
  @Matches(/^\d{1,10}(\.\d{1,4})?$/, {
    message: 'rate_value must be a number with up to 4 decimals',
  })
  rate_value!: string;

  @Matches(DATE, { message: 'effective_from must be YYYY-MM-DD' })
  effective_from!: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  reference?: string;
}

export class UpdateSpecialGroupDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  name_ar?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  name_en?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  unit?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;
}

export class SpecialRateDto {
  @Matches(/^\d{1,10}(\.\d{1,4})?$/, {
    message: 'rate_value must be a number with up to 4 decimals',
  })
  rate_value!: string;

  @Matches(DATE, { message: 'effective_from must be YYYY-MM-DD' })
  effective_from!: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  reference?: string;
}

/* PUT /accounting/tax-setup/special-tags — tag (or untag) many items in one call */
export class SetSpecialTagsDto {
  @IsIn(['menu_item', 'inventory_item'])
  scope!: 'menu_item' | 'inventory_item';

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(500)
  @IsUUID('all', { each: true })
  item_ids!: string[];

  /* empty / null: remove the tag */
  @IsOptional()
  @IsUUID()
  special_group_id?: string | null;
}

export class SpecialTagsQueryDto {
  @IsIn(['menu_item', 'inventory_item'])
  scope!: 'menu_item' | 'inventory_item';

  @IsOptional()
  @IsUUID()
  special_group_id?: string;

  /* only items with / without a tag */
  @IsOptional()
  @IsIn(['tagged', 'untagged'])
  state?: 'tagged' | 'untagged';

  @IsOptional()
  @IsString()
  @MaxLength(100)
  q?: string;

  @IsOptional()
  @Matches(/^\d{1,4}$/)
  page?: string;

  @IsOptional()
  @Matches(/^\d{1,3}$/)
  page_size?: string;
}

export class UpdateTaxSettingsDto {
  @IsBoolean()
  enforce_period_lock!: boolean;
}
