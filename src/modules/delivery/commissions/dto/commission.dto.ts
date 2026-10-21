import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

import {
  BEARERS,
  CALC_TYPES,
  COMMISSION_BASES,
  FEE_TYPES,
  ORDER_TYPES,
  SCOPE_TYPES,
} from '../commissions.types';
import type {
  Bearer,
  CalcType,
  CommissionBase,
  FeeType,
  OrderType,
  ScopeType,
} from '../commissions.types';

export class CommissionTierDto {
  /* upper bound of the order base, inclusive; null = the last tier */
  @ValidateIf((_dto, value) => value !== null)
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  up_to!: number | null;

  @IsIn(['fixed', 'percent'])
  type!: 'fixed' | 'percent';

  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  value!: number;
}

/*
 * FR-DLV-010 — POST /delivery/providers/:id/commission-rules
 */
export class CreateCommissionRuleDto {
  @IsOptional()
  @IsString()
  @MaxLength(150)
  name?: string;

  @IsIn(SCOPE_TYPES)
  scope_type!: ScopeType;

  /* branch / category / menu item id */
  @IsOptional()
  @IsUUID()
  scope_id?: string;

  /* order_type: delivery | pickup */
  @IsOptional()
  @IsIn(ORDER_TYPES)
  scope_value?: OrderType;

  @IsIn(CALC_TYPES)
  calc_type!: CalcType;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  @Max(100)
  rate_percent?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  fixed_amount?: number;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => CommissionTierDto)
  tiers?: CommissionTierDto[];

  @IsIn(COMMISSION_BASES)
  commission_base!: CommissionBase;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  cap_amount?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1000)
  priority?: number;

  @IsDateString()
  effective_from!: string;

  @IsOptional()
  @IsDateString()
  effective_to?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  notes?: string;
}

export class UpdateCommissionRuleDto {
  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsString()
  @MaxLength(150)
  name?: string | null;

  @IsOptional()
  @IsIn(CALC_TYPES)
  calc_type?: CalcType;

  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  @Max(100)
  rate_percent?: number | null;

  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  fixed_amount?: number | null;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => CommissionTierDto)
  tiers?: CommissionTierDto[];

  @IsOptional()
  @IsIn(COMMISSION_BASES)
  commission_base?: CommissionBase;

  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  cap_amount?: number | null;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1000)
  priority?: number;

  @IsOptional()
  @IsDateString()
  effective_from?: string;

  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsDateString()
  effective_to?: string | null;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;

  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsString()
  @MaxLength(300)
  notes?: string | null;
}

export class ListRulesQueryDto {
  @IsOptional()
  @IsIn(SCOPE_TYPES)
  scope_type?: ScopeType;

  /* rules in force on this date */
  @IsOptional()
  @IsDateString()
  as_of?: string;

  @IsOptional()
  @IsIn(['true', 'false'])
  include_inactive?: 'true' | 'false';
}

/*
 * FR-DLV-011 — POST /delivery/providers/:id/fee-policies
 */
export class CreateFeePolicyDto {
  @IsIn(FEE_TYPES)
  fee_type!: FeeType;

  @IsIn(BEARERS)
  bearer!: Bearer;

  /* required when bearer = shared */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  @Max(100)
  restaurant_share_percent?: number;

  /* a campaign with its own split (until the promotions module) */
  @IsOptional()
  @IsString()
  @MaxLength(60)
  campaign_code?: string;

  @IsOptional()
  @IsString()
  @MaxLength(150)
  campaign_name?: string;

  @IsDateString()
  effective_from!: string;

  @IsOptional()
  @IsDateString()
  effective_to?: string;
}

export class UpdateFeePolicyDto {
  @IsOptional()
  @IsIn(BEARERS)
  bearer?: Bearer;

  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  @Max(100)
  restaurant_share_percent?: number | null;

  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsString()
  @MaxLength(150)
  campaign_name?: string | null;

  @IsOptional()
  @IsDateString()
  effective_from?: string;

  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsDateString()
  effective_to?: string | null;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;
}

export class ListFeePoliciesQueryDto {
  @IsOptional()
  @IsDateString()
  as_of?: string;

  @IsOptional()
  @IsIn(['true', 'false'])
  include_inactive?: 'true' | 'false';
}

export class SimulateLineDto {
  @IsOptional()
  @IsUUID()
  menu_item_id?: string;

  /* when there is no menu item (or to override its category) */
  @IsOptional()
  @IsUUID()
  category_id?: string;

  /* line total before tax and before discount */
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  amount!: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  tax_amount?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  discount_amount?: number;
}

export class SimulateFeeDto {
  @IsIn(FEE_TYPES)
  fee_type!: FeeType;

  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  amount!: number;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  campaign_code?: string;
}

/*
 * POST /delivery/providers/:id/commission/simulate — a sample basket.
 */
export class SimulateCommissionDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsIn(ORDER_TYPES)
  order_type?: OrderType;

  /* default today */
  @IsOptional()
  @IsDateString()
  date?: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => SimulateLineDto)
  lines!: SimulateLineDto[];

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  delivery_fee?: number;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => SimulateFeeDto)
  fees?: SimulateFeeDto[];
}
