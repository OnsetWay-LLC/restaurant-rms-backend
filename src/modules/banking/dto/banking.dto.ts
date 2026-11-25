import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsArray,
  IsBoolean,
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
  ValidateNested,
} from 'class-validator';

const MONEY = /^\d{1,14}(\.\d{1,4})?$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export const UNMATCHED_ITEM_TYPES = [
  'bank_fee',
  'interest',
  'unidentified_deposit',
  'timing_difference',
  'error',
] as const;

export type UnmatchedItemType = (typeof UNMATCHED_ITEM_TYPES)[number];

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

/* ----------------------------- bank accounts ---------------------- */

export class CreateBankAccountDto {
  @IsString()
  @MinLength(2)
  @MaxLength(150)
  bank_name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(150)
  account_name?: string;

  @IsString()
  @MinLength(3)
  @MaxLength(60)
  account_number!: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  iban?: string;

  @IsOptional()
  @Matches(/^[A-Za-z]{4}[A-Za-z]{2}[A-Za-z0-9]{2}([A-Za-z0-9]{3})?$/, {
    message: 'swift_bic must be a valid SWIFT/BIC code',
  })
  swift_bic?: string;

  @Matches(/^[A-Za-z]{3}$/, { message: 'currency_code must be 3 letters' })
  currency_code!: string;

  @IsUUID()
  gl_account_id!: string;

  @IsOptional()
  @IsUUID()
  fee_account_id?: string;

  @IsOptional()
  @IsUUID()
  interest_account_id?: string;

  @IsOptional()
  @IsUUID()
  cheques_payable_account_id?: string;
}

export class UpdateBankAccountDto {
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(150)
  bank_name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(150)
  account_name?: string;

  @IsOptional()
  @IsString()
  @MinLength(3)
  @MaxLength(60)
  account_number?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  iban?: string;

  @IsOptional()
  @Matches(/^[A-Za-z]{4}[A-Za-z]{2}[A-Za-z0-9]{2}([A-Za-z0-9]{3})?$/, {
    message: 'swift_bic must be a valid SWIFT/BIC code',
  })
  swift_bic?: string;

  @IsOptional()
  @IsUUID()
  fee_account_id?: string;

  @IsOptional()
  @IsUUID()
  interest_account_id?: string;

  @IsOptional()
  @IsUUID()
  cheques_payable_account_id?: string;
}

export class DeactivateBankAccountDto {
  /* BR-BNK-08: the number of pending items the caller was warned about */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  confirm_pending_items?: number;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

export class ListBankAccountsQueryDto extends PageQueryDto {
  @IsOptional()
  @IsIn(['true', 'false'])
  is_active?: 'true' | 'false';
}

export class CreateGatewayAccountDto {
  @Matches(/^[a-z0-9_]{2,40}$/, {
    message: 'gateway_code: lowercase letters, digits, _',
  })
  gateway_code!: string;

  @IsString()
  @MinLength(2)
  @MaxLength(150)
  name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  payment_method_code?: string;

  @IsUUID()
  bank_account_id!: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  statement_keyword?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(30)
  settlement_days?: number;
}

export class UpdateGatewayAccountDto {
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(150)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  payment_method_code?: string;

  @IsOptional()
  @IsUUID()
  bank_account_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  statement_keyword?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(30)
  settlement_days?: number;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;
}

/* ------------------------------- deposits ------------------------- */

export class DepositSessionDto {
  @IsUUID()
  cash_session_id!: string;

  @Matches(MONEY, {
    message: 'amount must be a positive number with up to 4 decimals',
  })
  amount!: string;
}

export class CreateCashDepositDto {
  @IsUUID()
  bank_account_id!: string;

  @Matches(DATE, { message: 'deposit_date must be YYYY-MM-DD' })
  deposit_date!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(60)
  receipt_no!: string;

  @IsIn(['cash_session', 'treasury'])
  source_type!: 'cash_session' | 'treasury';

  /* source_type = cash_session */
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => DepositSessionDto)
  sessions?: DepositSessionDto[];

  /* source_type = treasury: the cash box account and the amount */
  @IsOptional()
  @IsUUID()
  source_account_id?: string;

  @IsOptional()
  @Matches(MONEY, {
    message: 'amount must be a positive number with up to 4 decimals',
  })
  amount?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}

export class ListDepositsQueryDto extends PageQueryDto {
  @IsOptional()
  @IsUUID()
  bank_account_id?: string;

  @IsOptional()
  @IsIn(['draft', 'posted', 'voided'])
  status?: 'draft' | 'posted' | 'voided';

  @IsOptional()
  @Matches(DATE)
  from?: string;

  @IsOptional()
  @Matches(DATE)
  to?: string;
}

export class ReasonDto {
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  reason!: string;
}

/* ------------------------------ statements ------------------------ */

export class ImportStatementDto {
  @IsUUID()
  bank_account_id!: string;

  @IsOptional()
  @IsIn(['csv', 'mt940', 'ofx', 'camt'])
  file_format?: 'csv' | 'mt940' | 'ofx' | 'camt';
}

export class ListImportsQueryDto extends PageQueryDto {
  @IsOptional()
  @IsUUID()
  bank_account_id?: string;
}

export class ListLinesQueryDto extends PageQueryDto {
  @IsOptional()
  @IsIn(['unmatched', 'matched', 'partially_matched'])
  match_status?: 'unmatched' | 'matched' | 'partially_matched';
}

/* ------------------------------- matching ------------------------- */

export class AutoMatchDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(50)
  @Max(100)
  threshold?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(30)
  window_days?: number;
}

export class ListMatchesQueryDto extends PageQueryDto {
  @IsOptional()
  @IsUUID()
  bank_account_id?: string;

  @IsOptional()
  @IsIn(['confirmed', 'suggested', 'cancelled'])
  match_status?: 'confirmed' | 'suggested' | 'cancelled';
}

export class ManualMatchDto {
  @IsUUID()
  statement_line_id!: string;

  @IsUUID()
  journal_line_id!: string;
}

export class CandidatesQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(60)
  window_days?: number;
}

/* ------------------------------ unmatched ------------------------- */

export class ListUnmatchedQueryDto extends PageQueryDto {
  @IsOptional()
  @IsUUID()
  bank_account_id?: string;

  @IsOptional()
  @IsIn(UNMATCHED_ITEM_TYPES)
  item_type?: UnmatchedItemType;

  @IsOptional()
  @IsIn(['pending', 'posting_requested', 'resolved'])
  resolution_status?: 'pending' | 'posting_requested' | 'resolved';
}

export class ClassifyUnmatchedDto {
  @IsOptional()
  @IsUUID()
  statement_line_id?: string;

  @IsOptional()
  @IsIn(UNMATCHED_ITEM_TYPES)
  item_type?: UnmatchedItemType;

  @IsOptional()
  @IsUUID()
  counter_account_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}

/* ------------------------------ reports --------------------------- */

export class GenerateReconciliationDto {
  @IsUUID()
  bank_account_id!: string;

  @Matches(DATE, { message: 'period_start must be YYYY-MM-DD' })
  period_start!: string;

  @Matches(DATE, { message: 'period_end must be YYYY-MM-DD' })
  period_end!: string;
}

export class ListReportsQueryDto extends PageQueryDto {
  @IsOptional()
  @IsUUID()
  bank_account_id?: string;

  @IsOptional()
  @IsIn(['draft', 'approved', 'superseded', 'reopened'])
  status?: 'draft' | 'approved' | 'superseded' | 'reopened';
}
