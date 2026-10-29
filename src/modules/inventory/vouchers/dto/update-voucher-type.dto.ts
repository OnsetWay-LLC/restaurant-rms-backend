import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Min,
  ValidateIf,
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

  /*
   * Checklist item #2 — send null to clear it (numbering falls
   * back to IN-/OUT- by direction).
   */
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @Matches(/^[A-Za-z0-9]{2,10}$/, {
    message: 'number_prefix may contain letters and digits only (2–10)',
  })
  number_prefix?: string | null;
}
