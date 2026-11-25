import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDateString,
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
  ValidateNested,
} from 'class-validator';

const trim = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

/* ------------------------------ addresses ------------------------------ */

export class CreateAddressDto {
  @IsOptional()
  @IsString()
  @MaxLength(30)
  label?: string;

  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(200)
  line1!: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  line2?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  city?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  area?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  building?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  notes?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(-90)
  @Max(90)
  latitude?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(-180)
  @Max(180)
  longitude?: number;

  @IsOptional()
  @IsBoolean()
  is_default?: boolean;
}

export class UpdateAddressDto {
  @IsOptional()
  @IsString()
  @MaxLength(30)
  label?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(200)
  line1?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  line2?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  city?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  area?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  building?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  notes?: string | null;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(-90)
  @Max(90)
  latitude?: number | null;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(-180)
  @Max(180)
  longitude?: number | null;

  @IsOptional()
  @IsBoolean()
  is_default?: boolean;
}

/* ------------------------------- notes -------------------------------- */

export const NOTE_VISIBILITY = ['all', 'managers'] as const;

export class CreateNoteDto {
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(1000)
  body!: string;

  @IsOptional()
  @IsIn(NOTE_VISIBILITY)
  visibility?: (typeof NOTE_VISIBILITY)[number];

  @IsOptional()
  @IsBoolean()
  is_pinned?: boolean;
}

export class UpdateNoteDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(1000)
  body?: string;

  @IsOptional()
  @IsIn(NOTE_VISIBILITY)
  visibility?: (typeof NOTE_VISIBILITY)[number];

  @IsOptional()
  @IsBoolean()
  is_pinned?: boolean;
}

/* ----------------------------- occasions ------------------------------ */

export const OCCASION_TYPES = ['birthday', 'anniversary', 'other'] as const;

export class CreateOccasionDto {
  @IsIn(OCCASION_TYPES)
  occasion_type!: (typeof OCCASION_TYPES)[number];

  @IsOptional()
  @IsString()
  @MaxLength(100)
  label?: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(12)
  month!: number;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(31)
  day!: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1900)
  @Max(2200)
  year?: number;
}

export class UpcomingOccasionsQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(366)
  days?: number;

  @IsOptional()
  @IsIn(OCCASION_TYPES)
  occasion_type?: (typeof OCCASION_TYPES)[number];
}

/* ------------------------------- wallet ------------------------------- */

export const TOPUP_METHODS = ['cash', 'card', 'bank_transfer'] as const;

/* amounts are strings with up to 4 decimals, like the other money fields */
const MONEY = /^\d{1,14}(\.\d{1,4})?$/;

export class WalletTopupDto {
  @Matches(MONEY, {
    message: 'amount must be a positive number with up to 4 decimals',
  })
  amount!: string;

  @IsIn(TOPUP_METHODS)
  method!: (typeof TOPUP_METHODS)[number];

  @IsUUID()
  branch_id!: string;

  /* cash top-ups go through the cashier's open cash session */
  @IsOptional()
  @IsUUID()
  terminal_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  reference?: string;
}

export class WalletAdjustDto {
  @Matches(MONEY, {
    message: 'amount must be a positive number with up to 4 decimals',
  })
  amount!: string;

  @IsIn(['in', 'out'])
  direction!: 'in' | 'out';

  @IsUUID()
  branch_id!: string;

  @Transform(trim)
  @IsString()
  @MinLength(5)
  @MaxLength(500)
  reason!: string;
}

export class ListWalletTxQueryDto {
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

/* -------------------------------- DSAR -------------------------------- */

export const DSAR_TYPES = [
  'access',
  'rectify',
  'erase',
  'portability',
] as const;
export const DSAR_STATUSES = [
  'open',
  'in_progress',
  'completed',
  'rejected',
] as const;

export class CreateDsarDto {
  @IsUUID()
  customer_id!: string;

  @IsIn(DSAR_TYPES)
  request_type!: (typeof DSAR_TYPES)[number];

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  details?: string;
}

export class ListDsarQueryDto {
  @IsOptional()
  @IsIn(DSAR_STATUSES)
  status?: (typeof DSAR_STATUSES)[number];

  @IsOptional()
  @IsUUID()
  customer_id?: string;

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

export class RectifyFieldsDto {
  @IsOptional()
  @IsString()
  @MaxLength(150)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(150)
  email?: string | null;

  @IsOptional()
  @IsDateString()
  dob?: string | null;
}

export class CompleteDsarDto {
  /* rectify: the corrected fields to apply */
  @IsOptional()
  @ValidateNested()
  @Type(() => RectifyFieldsDto)
  fields?: RectifyFieldsDto;
}

export class RejectDsarDto {
  @Transform(trim)
  @IsString()
  @MinLength(5)
  @MaxLength(500)
  reason!: string;
}

/* ------------------------------ segments ------------------------------ */

export class SegmentRulesDto {
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  min_spend?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  max_spend?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  min_visits?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  max_visits?: number;

  /* ordered at this branch at least once */
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  /* last order was at least N days ago */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  last_order_older_than_days?: number;

  /* last order was within the last N days */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  last_order_within_days?: number;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(5)
  @IsIn(['new', 'active', 'regular', 'at_risk', 'churned'], { each: true })
  health?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsUUID('all', { each: true })
  vip_tier_ids?: string[];

  @IsOptional()
  @IsBoolean()
  has_allergy?: boolean;
}

export class SegmentPreviewDto {
  @ValidateNested()
  @Type(() => SegmentRulesDto)
  rules!: SegmentRulesDto;
}

export class CreateSegmentDto {
  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  description?: string;

  @ValidateNested()
  @Type(() => SegmentRulesDto)
  rules!: SegmentRulesDto;
}

export class UpdateSegmentDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  description?: string | null;

  @IsOptional()
  @ValidateNested()
  @Type(() => SegmentRulesDto)
  rules?: SegmentRulesDto;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;
}

export class SegmentMembersQueryDto {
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

/* ------------------------------ merge/settings ------------------------- */

export class MergeCustomersDto {
  /* the duplicate that is folded into the surviving file */
  @IsUUID()
  duplicate_id!: string;

  @Transform(trim)
  @IsString()
  @MinLength(5)
  @MaxLength(500)
  reason!: string;
}

export class UpdateCrmSettingsDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(240)
  retention_months?: number;

  @IsOptional()
  @IsBoolean()
  auto_anonymize?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  consent_version?: string;

  @IsOptional()
  @IsString()
  @MinLength(20)
  @MaxLength(4000)
  consent_text?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  health_active_days?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  health_regular_days?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  health_at_risk_days?: number;
}

export class RetentionQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;
}
