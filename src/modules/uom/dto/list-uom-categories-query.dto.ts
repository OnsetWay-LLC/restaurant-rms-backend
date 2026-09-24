import { Type } from 'class-transformer';

import { IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';

import type { UomDimension } from '../uom-categories.types';

export class ListUomCategoriesQueryDto {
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

  @IsOptional()
  @IsIn(['weight', 'volume', 'count', 'length', 'area', 'time', 'other'])
  dimension?: UomDimension;
}
