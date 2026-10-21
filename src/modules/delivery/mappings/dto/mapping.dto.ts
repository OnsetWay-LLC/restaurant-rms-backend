import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

import { MAPPING_KINDS, MAPPING_TYPES } from '../mappings.types';
import type { MappingKind, MappingType } from '../mappings.types';

export class CatalogEntryDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  code!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  name!: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  price?: number;
}

export class ImportCatalogDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsIn(MAPPING_KINDS)
  kind?: MappingKind;

  @IsArray()
  @ArrayMaxSize(5000)
  @ValidateNested({ each: true })
  @Type(() => CatalogEntryDto)
  entries!: CatalogEntryDto[];

  /* true = entries not in this file are removed */
  @IsOptional()
  @IsBoolean()
  replace?: boolean;
}

export class CatalogQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsIn(MAPPING_KINDS)
  kind?: MappingKind;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;
}

export class SuggestMappingsDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsIn(MAPPING_KINDS)
  kind?: MappingKind;
}

export class MappingComponentDto {
  @IsOptional()
  @IsUUID()
  menu_item_id?: string;

  @IsOptional()
  @IsUUID()
  combo_id?: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  @Max(1000)
  quantity?: number;
}

export class CreateMappingDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsIn(MAPPING_KINDS)
  kind!: MappingKind;

  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  provider_code!: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  provider_name?: string;

  @IsOptional()
  @IsIn(MAPPING_TYPES)
  mapping_type?: MappingType;

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => MappingComponentDto)
  components?: MappingComponentDto[];

  /* kind = modifier */
  @IsOptional()
  @IsUUID()
  modifier_option_id?: string;

  /* set when the user confirms a suggestion */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  @Max(1)
  similarity_score?: number;
}

export class ListMappingsQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsIn(MAPPING_KINDS)
  kind?: MappingKind;

  @IsOptional()
  @IsIn(['active', 'void', 'all'])
  status?: 'active' | 'void' | 'all';

  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;
}

export class CoverageQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;
}
