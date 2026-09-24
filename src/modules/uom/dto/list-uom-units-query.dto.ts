import { Transform, Type } from 'class-transformer';
import type { TransformFnParams } from 'class-transformer';

import {
  IsBoolean,
  IsInt,
  IsOptional,
  IsUUID,
  Max,
  Min,
} from 'class-validator';

/*
 * Query-string values always arrive as text.
 *
 * Boolean('false') === true, so @Type(() => Boolean)
 * cannot be used here. Only the exact strings
 * 'true' / 'false' are converted; anything else is
 * left unchanged and rejected by @IsBoolean().
 */
function toBooleanQuery({ value }: TransformFnParams): unknown {
  const raw: unknown = value;

  if (raw === 'true') {
    return true;
  }

  if (raw === 'false') {
    return false;
  }

  return raw;
}

export class ListUomUnitsQueryDto {
  @IsOptional()
  @IsUUID()
  category_id?: string;

  @IsOptional()
  @Transform(toBooleanQuery)
  @IsBoolean()
  is_active?: boolean;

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
