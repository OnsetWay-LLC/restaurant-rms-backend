import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Min,
} from 'class-validator';

import { BASE_EFFECTS, VOUCHER_DIRECTIONS } from '../vouchers.types';
import type { BaseEffect, VoucherDirection } from '../vouchers.types';

/*
 * POST /inventory/voucher-types (owner).
 * base_effect: out → issue | waste | adjustment;
 *              in  → purchase | opening | adjustment.
 */
export class CreateVoucherTypeDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  name!: string;

  /*
   * Optional; generated from the name order when omitted.
   */
  @IsOptional()
  @Matches(/^[A-Za-z0-9_]{2,30}$/, {
    message: 'code may contain letters, digits and "_" (2–30)',
  })
  code?: string;

  @IsIn([...VOUCHER_DIRECTIONS])
  direction!: VoucherDirection;

  @IsIn([...BASE_EFFECTS])
  base_effect!: BaseEffect;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  sort_order?: number;

  /*
   * Checklist item #2 — this type's own numbering prefix (e.g.
   * "KIT"). Omitted → numbering stays IN-/OUT- by direction.
   */
  @IsOptional()
  @Matches(/^[A-Za-z0-9]{2,10}$/, {
    message: 'number_prefix may contain letters and digits only (2–10)',
  })
  number_prefix?: string;
}
