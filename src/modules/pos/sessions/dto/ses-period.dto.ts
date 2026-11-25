import { Type } from 'class-transformer';
import {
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

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/* FR-SES-011 */
export class CreatePeriodDto {
  /* omitted = all branches */
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsIn(['daily', 'weekly', 'monthly'])
  period_type!: 'daily' | 'weekly' | 'monthly';

  @IsOptional()
  @IsString()
  @MaxLength(100)
  name?: string;

  @Matches(DATE, { message: 'start_date must be YYYY-MM-DD' })
  start_date!: string;

  @Matches(DATE, { message: 'end_date must be YYYY-MM-DD' })
  end_date!: string;
}

export class ListPeriodsQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsIn(['open', 'closed', 'reopened'])
  status?: 'open' | 'closed' | 'reopened';
}

/* FR-SES-013 — BR-SES-12: a written reason of at least 20 characters. */
export class ReopenPeriodDto {
  @IsString()
  @MinLength(20, {
    message: 'Please explain the reason for reopening in enough detail.',
  })
  @MaxLength(1000)
  reason!: string;
}

export class ClosePeriodDto {
  @IsOptional()
  @IsUUID()
  acc_period_id?: string;
}

export class ListLockedExceptionsQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsIn(['pending', 'resolved'])
  status?: 'pending' | 'resolved';
}

export class ResolveLockedExceptionDto {
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  resolution_note!: string;
}

/* FR-SES-014 */
export class CreateSettlementDto {
  @IsUUID()
  branch_id!: string;

  @IsIn(['card', 'wallet', 'bank_transfer'])
  payment_method!: 'card' | 'wallet' | 'bank_transfer';

  @Matches(DATE, { message: 'period_start must be YYYY-MM-DD' })
  period_start!: string;

  @Matches(DATE, { message: 'period_end must be YYYY-MM-DD' })
  period_end!: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  @Max(999999999)
  settled_amount?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  @Max(999999999)
  fee_amount?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  @Max(999999)
  tolerance_amount?: number;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  bank_reference?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}

export class SetSettledDto {
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  @Max(999999999)
  settled_amount!: number;

  /* processor commission / fees withheld from the settlement */
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  @Max(999999999)
  fee_amount?: number;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  bank_reference?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}

export class MatchSettlementDto {
  @IsUUID()
  pos_payment_id!: string;

  /* the bank statement line / processor reference this payment settled in */
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  bank_reference!: string;

  @IsOptional()
  @IsUUID()
  bank_statement_line_id?: string;
}

export class ListSettlementsQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsIn(['draft', 'matched', 'partially_matched', 'disputed'])
  status?: 'draft' | 'matched' | 'partially_matched' | 'disputed';

  @IsOptional()
  @IsIn(['card', 'wallet', 'bank_transfer'])
  payment_method?: 'card' | 'wallet' | 'bank_transfer';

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
