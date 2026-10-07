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
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

export class ModifierOptionDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name!: string;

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
}

export class CreateModifierGroupDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name!: string;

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

export class ListModifierGroupsQueryDto {
  @IsOptional()
  @IsIn(['true', 'false'])
  include_inactive?: 'true' | 'false';
}
