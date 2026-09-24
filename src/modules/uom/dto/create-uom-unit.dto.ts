import {
  IsBoolean,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export class CreateUomUnitDto {
  @IsUUID()
  category_id!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(30)
  code!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  name!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(20)
  symbol!: string;

  @IsNumber()
  factor_to_category_base!: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(6)
  decimal_places?: number;

  @IsOptional()
  @IsBoolean()
  allow_fractional?: boolean;
}
