import { Type } from 'class-transformer';
import {
  IsDateString,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

/*
 * RCP B-4a — POST /recipes/production
 * Quantities are in the recipe yield unit.
 */
export class CreateProductionDto {
  /* head-office prep recipe (the branch copy is used when it exists) */
  @IsUUID()
  recipe_id!: string;

  @IsUUID()
  warehouse_id!: string;

  /* what the cook plans to make: the ingredients are scaled to it */
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  @Max(100000000)
  planned_qty!: number;

  /* what actually came out (default: planned_qty) */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  @Max(100000000)
  actual_qty?: number;

  @IsDateString({ strict: true })
  expiry_date!: string;

  /* shelf of the prepared product (default: the item's default shelf) */
  @IsOptional()
  @IsUUID()
  location_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}

export class ProductionPreviewQueryDto {
  @IsUUID()
  recipe_id!: string;

  @IsUUID()
  warehouse_id!: string;

  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  @Max(100000000)
  planned_qty!: number;
}

export class ListProductionQueryDto {
  @IsOptional()
  @IsUUID()
  recipe_id?: string;

  @IsOptional()
  @IsUUID()
  warehouse_id?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsDateString({ strict: true })
  from?: string;

  @IsOptional()
  @IsDateString({ strict: true })
  to?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

/*
 * 3.5 — POST /recipes/production/:id/reverse
 */
export class ReverseProductionDto {
  @IsString()
  @MaxLength(500)
  reason!: string;
}
