import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
  Min,
} from 'class-validator';

import { BASE_EFFECTS } from '../vouchers.types';
import type { BaseEffect } from '../vouchers.types';

/*
 * PATCH /inventory/voucher-types/:id. base_effect can change only on a
 * non-system type that was never used.
 */
export class UpdateVoucherTypeDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  name?: string;

  @IsOptional()
  @IsIn([...BASE_EFFECTS])
  base_effect?: BaseEffect;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  sort_order?: number;
}
