import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

export class CreateVipTierDto {
  @IsString()
  @Matches(/^[A-Z0-9_]{2,30}$/)
  tier_code!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(100)
  name!: string;

  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0)
  min_spend_threshold!: number;

  @IsInt()
  @Min(0)
  min_visit_count!: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(3650)
  evaluation_window_days?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(365)
  demotion_grace_days?: number;

  /* higher number = higher tier */
  @IsInt()
  @Min(1)
  priority!: number;
}

export class UpdateVipTierDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  name?: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0)
  min_spend_threshold?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  min_visit_count?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(3650)
  evaluation_window_days?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(365)
  demotion_grace_days?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  priority?: number;

  /* false archives the tier (a tier with customers is never deleted) */
  @IsOptional()
  @IsBoolean()
  is_active?: boolean;
}

export class SetVipDiscountPolicyDto {
  @IsIn(['percentage', 'amount'])
  discount_type!: 'percentage' | 'amount';

  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0.0001)
  discount_value!: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0.0001)
  max_discount_amount?: number | null;

  @IsOptional()
  @IsIn(['whole_order', 'matched_categories'])
  scope?: 'whole_order' | 'matched_categories';

  @IsOptional()
  @IsBoolean()
  stackable?: boolean;
}

export class VipOverrideDto {
  /* null removes the customer's VIP status */
  @IsOptional()
  @IsUUID()
  tier_id?: string | null;

  @IsString()
  @MinLength(3)
  @MaxLength(500)
  reason!: string;
}

export class VipHistoryQueryDto {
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
