import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

import {
  PRICING_METHODS,
  RECURRING_FREQUENCIES,
  VARIANCE_BEARERS,
} from '../trf-wave.types';
import type {
  PricingMethod,
  RecurringFrequency,
  VarianceBearer,
} from '../trf-wave.types';

const upperList = ({ value }: { value: unknown }): unknown => {
  if (!Array.isArray(value)) {
    return value;
  }

  const items: unknown[] = value;

  return items.map((item) =>
    typeof item === 'string' ? item.trim().toUpperCase() : item,
  );
};

/*
 * PATCH /transfers/settings
 */
export class UpdateTrfSettingsDto {
  @IsOptional()
  @IsBoolean()
  require_parent_approval?: boolean;

  @IsOptional()
  @Transform(upperList)
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(10)
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  parent_approval_role_codes?: string[];

  @IsOptional()
  @IsBoolean()
  escalation_enabled?: boolean;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(720)
  approval_remind_after_hours?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(720)
  approval_escalate_after_hours?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(2160)
  variance_escalate_after_hours?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(4320)
  variance_escalate_2_after_hours?: number;

  @IsOptional()
  @IsIn([...VARIANCE_BEARERS])
  variance_bearer?: VarianceBearer;

  @IsOptional()
  @IsBoolean()
  recurring_enabled?: boolean;

  @IsOptional()
  @IsBoolean()
  suggestions_enabled?: boolean;
}

/*
 * PUT /transfers/pricing-policy — no branch ids = the restaurant-wide
 * policy; both ids = an exception for that pair of branches.
 */
export class UpsertPricingPolicyDto {
  @IsOptional()
  @IsUUID()
  source_branch_id?: string;

  @IsOptional()
  @IsUUID()
  destination_branch_id?: string;

  @IsIn([...PRICING_METHODS])
  pricing_method!: PricingMethod;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0)
  @Max(100)
  markup_percent?: number;
}

export class ListIntercompanyQueryDto {
  @IsOptional()
  @IsIn(['open', 'settled'])
  status?: 'open' | 'settled';

  @IsOptional()
  @IsUUID()
  branch_id?: string;
}

export class SettleIntercompanyDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class CreateRecurringDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(150)
  name!: string;

  @IsUUID()
  template_id!: string;

  @IsIn([...RECURRING_FREQUENCIES])
  frequency!: RecurringFrequency;

  /* weekly: 0 = Sunday .. 6 = Saturday */
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(6)
  weekday?: number;

  /* monthly: 1..28 */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(28)
  day_of_month?: number;

  /* first run, YYYY-MM-DD (today or later) */
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  start_on!: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  end_on?: string;

  @IsOptional()
  @IsBoolean()
  auto_submit?: boolean;
}

export class UpdateRecurringDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(150)
  name?: string;

  @IsOptional()
  @IsIn([...RECURRING_FREQUENCIES])
  frequency?: RecurringFrequency;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(6)
  weekday?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(28)
  day_of_month?: number;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  next_run_on?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  end_on?: string;

  @IsOptional()
  @IsBoolean()
  auto_submit?: boolean;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;
}

export class ListSuggestionsQueryDto {
  @IsOptional()
  @IsIn(['open', 'converted', 'dismissed', 'expired'])
  status?: 'open' | 'converted' | 'dismissed' | 'expired';
}

export class ConvertSuggestionsDto {
  @IsArray()
  @ArrayMaxSize(200)
  @IsUUID('all', { each: true })
  @Type(() => String)
  suggestion_ids!: string[];
}

export class ListPendingVariancesQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;
}
