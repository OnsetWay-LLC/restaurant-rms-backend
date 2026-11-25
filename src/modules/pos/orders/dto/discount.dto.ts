import {
  IsIn,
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

export const COMP_REASONS = [
  'hospitality',
  'staff_meal',
  'quality_issue',
  'promotion',
  'other',
] as const;

export class ApplyDiscountDto {
  /* omit to discount the whole order */
  @IsOptional()
  @IsUUID()
  line_id?: string;

  @IsIn(['percent', 'amount'])
  kind!: 'percent' | 'amount';

  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0.001)
  @Max(99999999)
  value!: number;

  @IsOptional()
  @IsString()
  @Matches(/^[a-z0-9_]{2,30}$/)
  reason_code?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;

  /* a user above your cap approves with the PIN (B16 remote approval later) */
  @IsOptional()
  @IsString()
  @MaxLength(20)
  approver_pin?: string;

  @IsOptional()
  @IsUUID()
  approver_user_id?: string;
}

export class ApplyCompDto {
  @IsOptional()
  @IsUUID()
  line_id?: string;

  @IsIn(COMP_REASONS)
  reason_code!: (typeof COMP_REASONS)[number];

  @IsString()
  @MinLength(3)
  @MaxLength(300)
  reason!: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  approver_pin?: string;

  @IsOptional()
  @IsUUID()
  approver_user_id?: string;
}

export class SetDiscountPolicyDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsString()
  @Matches(/^[A-Z0-9_]{2,60}$/)
  role_code!: string;

  /* omit or null = unlimited */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  max_discount_percent?: number | null;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0)
  comp_daily_limit?: number | null;
}

export class DiscountPolicyQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;
}
