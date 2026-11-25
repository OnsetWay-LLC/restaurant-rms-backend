import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

const trim = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

const toBool = ({ value }: { value: unknown }): unknown =>
  value === 'true' ? true : value === 'false' ? false : value;

const MONEY = /^\d{1,12}(\.\d{1,3})?$/;
const DECIMAL = /^\d{1,4}(\.\d{1,3})?$/;

export class PageQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;
}

/* ------------------------------- settings ------------------------------ */

export class UpdateLoyaltySettingsDto {
  /* rules start at this moment; omitted = now (never in the past) */
  @IsOptional()
  @IsDateString()
  effective_from?: string;

  @Transform(trim)
  @IsString()
  @MinLength(3)
  @MaxLength(300)
  reason!: string;

  @IsOptional()
  @Matches(DECIMAL, { message: 'earn_rate must be a number between 0 and 10' })
  earn_rate?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100000)
  points_per_unit?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100000)
  redeem_multiple?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  min_redeem_points?: number;

  @IsOptional()
  @Matches(/^\d{1,3}(\.\d{1,2})?$/, {
    message: 'max_redeem_pct must be 1 to 100',
  })
  max_redeem_pct?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(3)
  @Max(36)
  expiry_months?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(365)
  reminder_days?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  daily_cross_branch_cap?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  manager_adjust_cap?: number;

  @IsOptional()
  @IsBoolean()
  commission_on_redeemed_items?: boolean;

  @IsOptional()
  @IsBoolean()
  staff_participation?: boolean;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  same_day_alert_threshold?: number;

  /* chosen once: refused after the first point transaction */
  @IsOptional()
  @IsIn(['unified', 'per_branch'])
  balance_scope?: 'unified' | 'per_branch';

  @IsOptional()
  @IsIn(['deferred', 'simple'])
  accounting_method?: 'deferred' | 'simple';

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(120)
  gc_min_validity_months?: number;

  @IsOptional()
  @IsBoolean()
  gc_breakage_enabled?: boolean;

  @IsOptional()
  @Matches(MONEY, { message: 'gc_cash_refund_threshold must be an amount' })
  gc_cash_refund_threshold?: string;
}

export class SetCategoryRateDto {
  @IsUUID()
  category_id!: string;

  @Matches(DECIMAL, { message: 'earn_rate must be a number between 0 and 10' })
  earn_rate!: string;
}

export class UpdateCategoryRateDto {
  @IsOptional()
  @Matches(DECIMAL, { message: 'earn_rate must be a number between 0 and 10' })
  earn_rate?: string;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;
}

export class SetBranchProgramDto {
  @IsBoolean()
  enabled!: boolean;
}

export class SetTierMultiplierDto {
  @Matches(DECIMAL, {
    message: 'earn_multiplier must be a number between 0 and 10',
  })
  earn_multiplier!: string;
}

/* ----------------------------- customer file --------------------------- */

export class EnrollDto {
  @IsBoolean()
  consent!: boolean;

  @IsOptional()
  @IsIn(['pos', 'qr', 'phone', 'web'])
  channel?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;
}

export class UnenrollDto {
  @Transform(trim)
  @IsString()
  @MinLength(3)
  @MaxLength(300)
  reason!: string;
}

export class TransactionsQueryDto extends PageQueryDto {
  @IsOptional()
  @IsIn([
    'earn',
    'redeem',
    'expire',
    'cancel',
    'adjust',
    'bonus',
    'reversal',
    'restore',
  ])
  type?: string;

  @IsOptional()
  @IsDateString()
  from?: string;

  @IsOptional()
  @IsDateString()
  to?: string;
}

export class AdjustPointsDto {
  @IsUUID()
  branch_id!: string;

  /* positive adds, negative removes */
  @Type(() => Number)
  @IsInt()
  @Min(-1000000)
  @Max(1000000)
  points!: number;

  @Transform(trim)
  @IsString()
  @MinLength(3)
  @MaxLength(300)
  reason!: string;
}

export class DecideAdjustmentDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(300)
  note?: string;
}

export class ListAdjustmentsQueryDto extends PageQueryDto {
  @IsOptional()
  @IsIn(['pending', 'applied', 'rejected'])
  status?: string;
}

export class ExtendLotDto {
  @IsDateString()
  new_expires_at!: string;

  @Transform(trim)
  @IsString()
  @MinLength(3)
  @MaxLength(300)
  reason!: string;
}

export class SetPinDto {
  @Matches(/^\d{4,6}$/, { message: 'pin must be 4 to 6 digits' })
  pin!: string;

  @IsOptional()
  @IsString()
  @MaxLength(12)
  current_pin?: string;
}

export class GrantTierDto {
  @IsUUID()
  tier_id!: string;

  @IsOptional()
  @IsDateString()
  valid_until?: string;

  @Transform(trim)
  @IsString()
  @MinLength(3)
  @MaxLength(300)
  reason!: string;
}

export class RecomputeQueryDto {
  @IsOptional()
  @Transform(toBool)
  @IsBoolean()
  fix?: boolean;
}

/* -------------------------------- bonuses ------------------------------ */

export class CreateBonusRuleDto {
  @IsIn(['first_visit', 'birthday', 'profile_completion'])
  bonus_type!: 'first_visit' | 'birthday' | 'profile_completion';

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100000)
  points!: number;
}

export class UpdateBonusRuleDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100000)
  points?: number;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;
}

/* -------------------------------- rewards ------------------------------ */

export class CreateRewardDto {
  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  name!: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  description?: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(10000000)
  points_cost!: number;

  @IsIn(['menu_item', 'discount_amount', 'discount_percent'])
  reward_type!: 'menu_item' | 'discount_amount' | 'discount_percent';

  @IsOptional()
  @IsUUID()
  menu_item_id?: string;

  @IsOptional()
  @Matches(MONEY, { message: 'discount_value must be an amount' })
  discount_value?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @IsUUID('all', { each: true })
  branch_ids?: string[];

  @IsOptional()
  @IsUUID()
  min_tier_id?: string;

  @IsOptional()
  @IsDateString()
  valid_from?: string;

  @IsOptional()
  @IsDateString()
  valid_to?: string;
}

export class UpdateRewardDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  description?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(10000000)
  points_cost?: number;

  @IsOptional()
  @IsUUID()
  menu_item_id?: string;

  @IsOptional()
  @Matches(MONEY, { message: 'discount_value must be an amount' })
  discount_value?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @IsUUID('all', { each: true })
  branch_ids?: string[];

  @IsOptional()
  @IsUUID()
  min_tier_id?: string;

  @IsOptional()
  @IsDateString()
  valid_from?: string;

  @IsOptional()
  @IsDateString()
  valid_to?: string;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;
}

export class ListRewardsQueryDto extends PageQueryDto {
  @IsOptional()
  @Transform(toBool)
  @IsBoolean()
  active?: boolean;
}

export class ListRewardRedemptionsQueryDto extends PageQueryDto {
  @IsOptional()
  @IsUUID()
  customer_id?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;
}

export class AvailableRewardsQueryDto {
  @IsUUID()
  branch_id!: string;
}

export class RedeemRewardDto {
  @IsUUID()
  customer_id!: string;

  @IsUUID()
  branch_id!: string;

  @IsOptional()
  @IsUUID()
  order_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(12)
  pin?: string;

  @IsOptional()
  @Matches(/^\d{4}$/)
  phone_last4?: string;
}

export class CancelRewardRedemptionDto {
  @Transform(trim)
  @IsString()
  @MinLength(3)
  @MaxLength(300)
  reason!: string;
}

/* ---------------------------- redemption preview ----------------------- */

export class PreviewRedemptionDto {
  @IsUUID()
  customer_id!: string;

  @IsUUID()
  branch_id!: string;

  @IsOptional()
  @IsUUID()
  order_id?: string;

  @IsOptional()
  @Matches(MONEY, { message: 'eligible_amount must be an amount' })
  eligible_amount?: string;

  @IsOptional()
  @Matches(MONEY, { message: 'bill_remaining must be an amount' })
  bill_remaining?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  requested_points?: number;

  @IsOptional()
  @IsBoolean()
  offers_stackable?: boolean;
}

/* -------------------------------- reports ------------------------------ */

export class ReportQueryDto {
  @IsOptional()
  @IsDateString()
  from?: string;

  @IsOptional()
  @IsDateString()
  to?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsIn(['json', 'csv'])
  format?: 'json' | 'csv';

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(5000)
  limit?: number;
}

export class ExpiringQueryDto extends ReportQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(365)
  within_days?: number;
}
