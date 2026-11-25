import { Type } from 'class-transformer';
import {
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
} from 'class-validator';

import { PageQueryDto } from './banking.dto';

const MONEY = /^\d{1,14}(\.\d{1,4})?$/;
const RATE = /^\d{1,10}(\.\d{1,8})?$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/* ------------------------------ BNK-004 --------------------------- */

export class CreateTransferDto {
  /* exactly one of the two sources / targets */
  @IsOptional()
  @IsUUID()
  from_bank_account_id?: string;

  @IsOptional()
  @IsUUID()
  from_gl_account_id?: string;

  @IsOptional()
  @IsUUID()
  to_bank_account_id?: string;

  @IsOptional()
  @IsUUID()
  to_gl_account_id?: string;

  @Matches(MONEY, {
    message: 'amount must be a positive number with up to 4 decimals',
  })
  amount!: string;

  @Matches(DATE, { message: 'transfer_date must be YYYY-MM-DD' })
  transfer_date!: string;

  /* required when the two currencies differ: target units per 1 source unit */
  @IsOptional()
  @Matches(RATE, {
    message: 'exchange_rate must be a positive number with up to 8 decimals',
  })
  exchange_rate?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  reference?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}

export class ListTransfersQueryDto extends PageQueryDto {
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

/* ------------------------------ CHQ-004..009 ---------------------- */

export class DepositChequeDto {
  @Matches(DATE, { message: 'presented_on must be YYYY-MM-DD' })
  presented_on!: string;
}

export const BOUNCE_REASONS = [
  'insufficient_funds',
  'signature_mismatch',
  'account_closed',
  'other',
] as const;

export class BounceChequeDto {
  @IsIn(BOUNCE_REASONS)
  reason_code!: (typeof BOUNCE_REASONS)[number];

  /* required when reason_code is "other" */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;

  /*
   * Z2_FIN: default true - the supplier invoices the cheque paid are opened
   * again and a restoring journal entry is posted. false = the old behaviour
   * (park the amount in cheques payable, void the payment from purchasing).
   */
  @IsOptional()
  @IsBoolean()
  reopen_invoices?: boolean;
}

export class ReplaceChequeDto {
  @IsUUID()
  cheque_book_id!: string;

  /* default = the amount of the replaced cheque */
  @IsOptional()
  @Matches(MONEY, {
    message: 'amount must be a positive number with up to 4 decimals',
  })
  amount?: string;

  @Matches(DATE, { message: 'issue_date must be YYYY-MM-DD' })
  issue_date!: string;

  @Matches(DATE, { message: 'due_date must be YYYY-MM-DD' })
  due_date!: string;

  /* required when the amount differs from the replaced cheque */
  @IsOptional()
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  note?: string;
}

export class UpdateChequeAlertConfigDto {
  @IsOptional()
  @IsBoolean()
  is_enabled?: boolean;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(60)
  days_before_due?: number;

  @IsOptional()
  @IsBoolean()
  channel_in_app?: boolean;

  @IsOptional()
  @IsBoolean()
  channel_email?: boolean;
}

export class ListChequeAlertsQueryDto extends PageQueryDto {
  @IsOptional()
  @IsIn(['warning', 'critical'])
  severity?: 'warning' | 'critical';

  @IsOptional()
  @Matches(DATE)
  from?: string;
}

export class BounceWarningQueryDto {
  @IsUUID()
  supplier_id!: string;
}
