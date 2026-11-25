import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsDefined,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

import { BENEFIT_TYPES, PROMO_TYPES } from '../engine/engine.types';

export const MONEY_RE = /^\d{1,14}(\.\d{1,4})?$/;
const HM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

const trim = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;
const upper = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim().toUpperCase() : value;

export const CHANNEL_CODES = [
  'dine_in',
  'takeaway',
  'delivery',
  'delivery_own',
  'delivery_aggregator',
  'kiosk',
  'mobile_app',
  'web_ordering',
  'call_center',
  'drive_thru',
  'qr_order',
] as const;

/* ------------------------------ shared ------------------------------ */

export class ItemTargetDto {
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @IsUUID('all', { each: true })
  item_ids?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @IsUUID('all', { each: true })
  category_ids?: string[];
}

export class PromoParamsDto {
  @IsOptional()
  @ValidateNested()
  @Type(() => ItemTargetDto)
  eligible_items?: ItemTargetDto;

  @IsOptional()
  @Matches(MONEY_RE)
  bundle_price?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1000)
  max_applications?: number;

  @IsOptional()
  @Matches(MONEY_RE)
  hint_threshold?: string;
}

/* --------------------------- create / update ------------------------- */

export class CreatePromotionDto {
  @Transform(upper)
  @IsString()
  @Matches(/^[A-Z0-9][A-Z0-9_-]{1,59}$/)
  code!: string;

  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(150)
  name_ar!: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(150)
  name_en?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;

  @IsIn(PROMO_TYPES)
  promo_type!: string;

  @IsOptional()
  @IsDateString()
  valid_from?: string;

  @IsOptional()
  @IsDateString()
  valid_to?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(10000)
  priority?: number;

  @IsOptional()
  @IsIn(['stackable', 'exclusive_in_group', 'exclusive_global'])
  exclusivity?: string;

  @IsOptional()
  @Transform(upper)
  @IsString()
  @MaxLength(60)
  stacking_group_code?: string;

  @IsOptional()
  @IsIn(['item', 'order'])
  apply_on?: string;

  @IsOptional()
  @IsIn(['original', 'post_discount'])
  stack_basis?: string;

  @IsOptional()
  @IsBoolean()
  requires_coupon?: boolean;

  @IsOptional()
  @ValidateNested()
  @Type(() => PromoParamsDto)
  params?: PromoParamsDto;
}

export class UpdatePromotionDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(150)
  name_ar?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(150)
  name_en?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;

  @IsOptional()
  @IsBoolean()
  requires_coupon?: boolean;

  @IsOptional()
  @ValidateNested()
  @Type(() => PromoParamsDto)
  params?: PromoParamsDto;

  @IsOptional()
  @IsIn(['item', 'order'])
  apply_on?: string;
}

export class ListPromotionsQueryDto {
  @IsOptional()
  @IsString()
  status?: string;

  @IsOptional()
  @IsString()
  type?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  q?: string;

  @IsOptional()
  @Transform(
    ({ value }: { value: unknown }) => value === 'true' || value === true,
  )
  @IsBoolean()
  current_only?: boolean;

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

/* ------------------------------ rules ------------------------------- */

export class CreateRuleDto {
  @IsOptional()
  @IsString()
  @MaxLength(150)
  label?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1000)
  rule_priority?: number;
}

export class ReplaceConditionsDto {
  /* the whole tree, or null for "always" */
  @IsDefined()
  root!: unknown;
}

export class BenefitParamsDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  buy_qty?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  get_qty?: number;

  @IsOptional()
  @ValidateNested()
  @Type(() => ItemTargetDto)
  buy_scope?: ItemTargetDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => ItemTargetDto)
  get_scope?: ItemTargetDto;

  @IsOptional()
  @Matches(MONEY_RE)
  get_discount_percent?: string;

  @IsOptional()
  @IsIn(['cheapest', 'most_expensive', 'same_item', 'customer_choice'])
  selection?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(10000)
  max_repeats?: number;

  @IsOptional()
  @ValidateNested()
  @Type(() => ItemTargetDto)
  trigger_scope?: ItemTargetDto;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  trigger_min_qty?: number;

  @IsOptional()
  @ValidateNested()
  @Type(() => ItemTargetDto)
  grant_scope?: ItemTargetDto;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  grant_qty?: number;

  @IsOptional()
  @IsInt()
  @Min(2)
  @Max(20)
  group_size?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(19)
  discounted_qty_per_group?: number;

  @IsOptional()
  @IsIn(['cheapest_matched', 'most_expensive_matched'])
  policy?: string;

  @IsOptional()
  @Matches(MONEY_RE)
  max_covered_fee?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  quantity?: number;
}

export class BenefitDto {
  @IsIn(BENEFIT_TYPES)
  benefit_type!: string;

  @IsOptional()
  @IsIn(['order', 'item', 'category'])
  scope?: string;

  @IsOptional()
  @Matches(MONEY_RE)
  value_numeric?: string;

  @IsOptional()
  @Matches(MONEY_RE)
  max_discount_amount?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(10000)
  max_applications_per_order?: number;

  @IsOptional()
  @ValidateNested()
  @Type(() => ItemTargetDto)
  target_items?: ItemTargetDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => BenefitParamsDto)
  params?: BenefitParamsDto;
}

export class ReplaceBenefitsDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => BenefitDto)
  benefits!: BenefitDto[];
}

/* --------------------------- schedule / scope ----------------------- */

export class WindowDto {
  @IsInt()
  @Min(0)
  @Max(6)
  day_of_week!: number;

  @Matches(HM_RE)
  start!: string;

  @Matches(HM_RE)
  end!: string;
}

export class ExcludedDateDto {
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  date!: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  reason?: string;
}

export class ReplaceScheduleDto {
  @IsOptional()
  @IsDateString()
  valid_from?: string | null;

  @IsOptional()
  @IsDateString()
  valid_to?: string | null;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => WindowDto)
  windows?: WindowDto[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(400)
  @ValidateNested({ each: true })
  @Type(() => ExcludedDateDto)
  excluded_dates?: ExcludedDateDto[];
}

export class ReplaceScopeDto {
  @IsOptional()
  @IsBoolean()
  all_channels?: boolean;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsIn(CHANNEL_CODES, { each: true })
  channels?: string[];

  @IsOptional()
  @IsBoolean()
  all_branches?: boolean;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @IsUUID('all', { each: true })
  branch_ids?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @IsUUID('all', { each: true })
  excluded_branch_ids?: string[];
}

export class CustomerScopeItemDto {
  @IsIn([
    'customer_segment',
    'is_first_order',
    'loyalty_tier',
    'has_birthday_within_days',
    'lifetime_spend_gte',
    'specific_customer',
  ])
  condition_type!: string;

  @IsDefined()
  value!: string | number | boolean | string[];
}

export class ReplaceCustomerScopeDto {
  @IsArray()
  @ArrayMaxSize(30)
  @ValidateNested({ each: true })
  @Type(() => CustomerScopeItemDto)
  scopes!: CustomerScopeItemDto[];
}

export class LimitItemDto {
  @IsIn([
    'max_total_redemptions',
    'max_redemptions_per_customer',
    'max_redemptions_per_customer_per_day',
    'max_redemptions_per_day',
    'max_redemptions_per_branch',
    'min_order_amount',
    'max_order_amount',
    'min_items_count',
    'budget_amount',
    'max_total_discount_amount',
  ])
  limit_type!: string;

  @Matches(MONEY_RE)
  limit_value!: string;
}

export class ReplaceLimitsDto {
  @IsArray()
  @ArrayMaxSize(12)
  @ValidateNested({ each: true })
  @Type(() => LimitItemDto)
  limits!: LimitItemDto[];

  /* an explicit statement that this promotion has no limit at all */
  @IsOptional()
  @IsBoolean()
  no_limits_confirmed?: boolean;
}

export class TierItemDto {
  @IsInt()
  @Min(1)
  @Max(20)
  tier_no!: number;

  @Matches(MONEY_RE)
  min_amount!: string;

  @IsIn(['percentage_discount', 'fixed_amount_discount', 'free_delivery'])
  benefit_type!: string;

  @IsOptional()
  @Matches(MONEY_RE)
  value_numeric?: string;

  @IsOptional()
  @IsIn(['subtotal', 'eligible_items_subtotal'])
  basis?: string;
}

export class ReplaceTiersDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => TierItemDto)
  tiers!: TierItemDto[];
}

export class ReplaceStackingDto {
  @IsInt()
  @Min(0)
  @Max(10000)
  priority!: number;

  @IsIn(['stackable', 'exclusive_in_group', 'exclusive_global'])
  exclusivity!: string;

  @IsOptional()
  @Transform(upper)
  @IsString()
  @MaxLength(60)
  stacking_group_code?: string | null;

  @IsOptional()
  @IsIn(['original', 'post_discount'])
  stack_basis?: string;
}

export class SlotItemDto {
  @IsUUID()
  menu_item_id!: string;

  @IsOptional()
  @Matches(MONEY_RE)
  upcharge?: string;
}

export class SlotDto {
  @IsInt()
  @Min(1)
  @Max(20)
  slot_no!: number;

  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  name_ar!: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  name_en?: string;

  @IsInt()
  @Min(1)
  @Max(50)
  required_qty!: number;

  @IsOptional()
  @IsBoolean()
  is_mandatory?: boolean;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => SlotItemDto)
  items!: SlotItemDto[];
}

export class ReplaceSlotsDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => SlotDto)
  slots!: SlotDto[];
}

export class ConflictPairDto {
  @Transform(upper)
  @IsString()
  @MaxLength(60)
  promotion_code!: string;

  @Transform(upper)
  @IsString()
  @MaxLength(60)
  conflicting_code!: string;

  @IsIn(['block_both', 'prefer_first', 'prefer_higher_value'])
  resolution!: string;
}

export class ReplaceConflictsDto {
  @IsArray()
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => ConflictPairDto)
  pairs!: ConflictPairDto[];
}

/* ----------------------------- lifecycle ---------------------------- */

export class SubmitPromotionDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class ApprovePromotionDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  comment?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  finance_justification_note?: string;
}

export class RejectPromotionDto {
  @Transform(trim)
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  reason!: string;
}

export class PublishPromotionDto {
  @IsOptional()
  @IsBoolean()
  confirm_margin_warning?: boolean;

  @IsOptional()
  @IsDateString()
  starts_at?: string;

  @IsOptional()
  @IsDateString()
  ends_at?: string;
}

export class PauseDto {
  @Transform(trim)
  @IsString()
  @MinLength(3)
  @MaxLength(300)
  reason!: string;
}

export class RollbackDto {
  @Transform(trim)
  @IsString()
  @MinLength(5)
  @MaxLength(500)
  reason!: string;
}

export class MarginSimulationDto {
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @IsUUID('all', { each: true })
  branch_ids?: string[];
}

/* ---------------------------- settings etc. ------------------------- */

export class UpdatePromoSettingsDto {
  @IsOptional()
  @IsIn(['priority', 'best_for_customer'])
  stacking_mode?: string;

  @IsOptional()
  @IsIn(['canon', 'promotion_first'])
  vip_precedence?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(200)
  best_combo_cap?: number;

  @IsOptional()
  @Matches(MONEY_RE)
  max_total_discount_percent?: string | null;

  @IsOptional()
  @Matches(MONEY_RE)
  max_total_discount_amount?: string | null;

  @IsOptional()
  @IsBoolean()
  clear_discount_cap?: boolean;

  @IsOptional()
  @IsIn(['block_manual_when_promo', 'allow_with_approval', 'allow_free'])
  manual_discount_mode?: string;

  @IsOptional()
  @IsBoolean()
  require_approval?: boolean;

  @IsOptional()
  @Matches(MONEY_RE)
  finance_approval_threshold?: string;

  @IsOptional()
  @Matches(MONEY_RE)
  finance_approval_discount_percent?: string;

  @IsOptional()
  @Matches(MONEY_RE)
  simulation_required_budget?: string;

  @IsOptional()
  @IsIn(['promotion_expense', 'sales_discount'])
  free_item_accounting?: string;

  @IsOptional()
  @IsIn(['zero_rated_gift', 'tax_on_cost', 'tax_on_full_price'])
  free_item_tax_policy?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(120)
  coupon_reserve_minutes?: number;
}

export class MarginPolicyDto {
  @IsIn(['tenant', 'category', 'item'])
  scope_type!: string;

  @IsOptional()
  @IsUUID()
  scope_ref_id?: string;

  @Matches(MONEY_RE)
  min_margin_percent!: string;

  @IsIn(['block', 'warn', 'require_approval'])
  breach_action!: string;
}

export class ReplaceMarginPoliciesDto {
  @IsArray()
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => MarginPolicyDto)
  policies!: MarginPolicyDto[];
}

export class CreateExceptionRequestDto {
  @IsUUID()
  branch_id!: string;

  @IsOptional()
  @IsUUID()
  promotion_id?: string;

  @IsIn(['extend_window', 'extra_local_discount', 'new_local_promotion'])
  request_type!: string;

  @IsObject()
  requested_value_json!: Record<string, unknown>;

  @Transform(trim)
  @IsString()
  @MinLength(20)
  @MaxLength(1000)
  reason!: string;
}

export class DecideExceptionDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  comment?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}
