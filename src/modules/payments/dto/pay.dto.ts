import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

import {
  CAPTURE_METHODS,
  INTENT_STATUSES,
  PROVIDER_MODES,
  REFUND_REASONS,
  SOURCE_TYPES,
} from '../payments.constants';
import type {
  CaptureMethod,
  IntentStatus,
  ProviderMode,
  SourceType,
} from '../payments.constants';

const trim = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

/* money arrives as a decimal string (a JSON number is accepted and stringified) */
const asMoneyText = ({ value }: { value: unknown }): unknown =>
  typeof value === 'number' ? String(value) : trim({ value });

const MONEY = /^\d{1,14}(\.\d{1,4})?$/;
const SIGNED_MONEY = /^-?\d{1,14}(\.\d{1,4})?$/;
const CURRENCY = /^[A-Za-z]{3}$/;

/* ------------------------------ provider configs ------------------------------ */

export class CreateProviderConfigDto {
  @Transform(trim)
  @IsString()
  @MaxLength(30)
  provider_code!: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  display_name!: string;

  @IsOptional()
  @IsIn(PROVIDER_MODES)
  mode?: ProviderMode;

  @IsOptional()
  @Matches(CURRENCY)
  default_currency?: string;

  @IsOptional()
  @IsIn(CAPTURE_METHODS)
  capture_method?: CaptureMethod;

  @IsOptional()
  @IsObject()
  settings?: Record<string, unknown>;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  secret_key?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  webhook_secret?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  publishable_key?: string;
}

export class UpdateProviderConfigDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  display_name?: string;

  @IsOptional()
  @IsIn(PROVIDER_MODES)
  mode?: ProviderMode;

  @IsOptional()
  @Matches(CURRENCY)
  default_currency?: string;

  @IsOptional()
  @IsIn(CAPTURE_METHODS)
  capture_method?: CaptureMethod;

  @IsOptional()
  @IsObject()
  settings?: Record<string, unknown>;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  secret_key?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  webhook_secret?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  publishable_key?: string;
}

export class FeeScheduleDto {
  @Transform(trim)
  @IsString()
  @MaxLength(30)
  provider_code!: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(30)
  method_type?: string;

  @IsOptional()
  @Matches(CURRENCY)
  currency?: string;

  @Transform(asMoneyText)
  @Matches(/^\d{1,3}(\.\d{1,4})?$/)
  percent!: string;

  @IsOptional()
  @Transform(asMoneyText)
  @Matches(MONEY)
  fixed_amount?: string;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;
}

/* ------------------------------ intents ------------------------------ */

export class CreateIntentDto {
  @Transform(asMoneyText)
  @Matches(MONEY, {
    message: 'amount must be a positive decimal with up to 4 decimals',
  })
  amount!: string;

  @IsOptional()
  @Matches(CURRENCY)
  currency?: string;

  @IsOptional()
  @IsIn(SOURCE_TYPES)
  source_type?: SourceType;

  @IsOptional()
  @IsUUID()
  source_id?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsUUID()
  terminal_id?: string;

  @IsOptional()
  @IsUUID()
  customer_id?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(30)
  provider_code?: string;

  @IsOptional()
  @IsIn(CAPTURE_METHODS)
  capture_method?: CaptureMethod;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(250)
  description?: string;

  /* provider token of the payment method, e.g. Stripe "pm_..." (never a card number) */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  payment_method?: string;

  @IsOptional()
  @IsBoolean()
  confirm?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  return_url?: string;

  @Transform(trim)
  @IsString()
  @Length(8, 100)
  idempotency_key!: string;

  @IsOptional()
  @IsObject()
  metadata?: Record<string, string>;
}

export class ConfirmIntentDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  payment_method?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  return_url?: string;
}

export class CaptureIntentDto {
  @IsOptional()
  @Transform(asMoneyText)
  @Matches(MONEY)
  amount?: string;
}

export class CancelIntentDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(250)
  reason?: string;
}

export class RefundIntentDto {
  @IsOptional()
  @Transform(asMoneyText)
  @Matches(MONEY)
  amount?: string;

  @IsOptional()
  @IsIn(REFUND_REASONS)
  reason?: (typeof REFUND_REASONS)[number];

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(300)
  note?: string;

  @Transform(trim)
  @IsString()
  @Length(8, 100)
  idempotency_key!: string;
}

export class LinkPosPaymentDto {
  @IsUUID()
  pos_payment_id!: string;
}

export class ListIntentsQueryDto {
  @IsOptional()
  @IsIn(INTENT_STATUSES)
  status?: IntentStatus;

  @IsOptional()
  @IsIn(SOURCE_TYPES)
  source_type?: SourceType;

  @IsOptional()
  @IsUUID()
  source_id?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsDateString()
  from?: string;

  @IsOptional()
  @IsDateString()
  to?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  offset?: number;
}

export class PagingQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  offset?: number;
}

export class ListDisputesQueryDto extends PagingQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(40)
  status?: string;
}

export class ReconLinesQueryDto extends PagingQueryDto {
  @IsOptional()
  @IsIn([
    'matched',
    'amount_mismatch',
    'missing_local',
    'ignored',
    'acknowledged',
  ])
  match_status?: string;
}

/* ------------------------------ reconciliation ------------------------------ */

export class RunReconciliationDto {
  @IsUUID()
  config_id!: string;

  @IsDateString()
  from!: string;

  @IsDateString()
  to!: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class StatementLineDto {
  @Transform(trim)
  @IsString()
  @MaxLength(100)
  txn_id!: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(100)
  ref?: string;

  @IsIn(['charge', 'refund', 'fee', 'payout', 'dispute', 'other'])
  kind!: 'charge' | 'refund' | 'fee' | 'payout' | 'dispute' | 'other';

  @Transform(asMoneyText)
  @Matches(SIGNED_MONEY)
  gross!: string;

  @IsOptional()
  @Transform(asMoneyText)
  @Matches(SIGNED_MONEY)
  fee?: string;

  @IsOptional()
  @Transform(asMoneyText)
  @Matches(SIGNED_MONEY)
  net?: string;

  @Matches(CURRENCY)
  currency!: string;

  @IsOptional()
  @IsDateString()
  occurred_at?: string;
}

export class ImportStatementDto {
  @IsUUID()
  config_id!: string;

  @IsDateString()
  from!: string;

  @IsDateString()
  to!: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  note?: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(2000)
  @ValidateNested({ each: true })
  @Type(() => StatementLineDto)
  lines!: StatementLineDto[];
}

export class NoteDto {
  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(500)
  note!: string;
}

export class OptionalNoteDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  note?: string;
}
