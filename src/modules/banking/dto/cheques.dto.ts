import { Type } from 'class-transformer';
import {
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
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export class CreateChequeBookDto {
  @IsUUID()
  bank_account_id!: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  name?: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(999999999999)
  series_start_no!: number;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(999999999999)
  series_end_no!: number;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}

export class UpdateChequeBookDto {
  @IsOptional()
  @IsString()
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}

export class ListChequeBooksQueryDto extends PageQueryDto {
  @IsOptional()
  @IsUUID()
  bank_account_id?: string;

  @IsOptional()
  @IsIn(['active', 'exhausted', 'cancelled'])
  status?: 'active' | 'exhausted' | 'cancelled';
}

export class IssueChequeDto {
  @IsUUID()
  cheque_book_id!: string;

  /* the supplier payment (purchasing payment voucher) this cheque pays */
  @IsUUID()
  payment_voucher_id!: string;

  @Matches(MONEY, {
    message: 'amount must be a positive number with up to 4 decimals',
  })
  amount!: string;

  @IsOptional()
  @Matches(/^[A-Za-z]{3}$/, { message: 'currency_code must be 3 letters' })
  currency_code?: string;

  @Matches(DATE, { message: 'issue_date must be YYYY-MM-DD' })
  issue_date!: string;

  @Matches(DATE, { message: 'due_date must be YYYY-MM-DD' })
  due_date!: string;

  @IsOptional()
  @IsUUID()
  invoice_id?: string;
}

export class ListChequesQueryDto extends PageQueryDto {
  @IsOptional()
  @IsUUID()
  bank_account_id?: string;

  @IsOptional()
  @IsUUID()
  supplier_id?: string;

  @IsOptional()
  @IsIn(['pending', 'deposited', 'cleared', 'bounced', 'cancelled'])
  status?: 'pending' | 'deposited' | 'cleared' | 'bounced' | 'cancelled';

  @IsOptional()
  @Matches(DATE)
  due_from?: string;

  @IsOptional()
  @Matches(DATE)
  due_to?: string;
}

export class ClearChequeDto {
  @Matches(DATE, { message: 'cleared_on must be YYYY-MM-DD' })
  cleared_on!: string;
}

export class CancelChequeDto {
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  reason!: string;
}

export class StopPaymentDto {
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  reason!: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  bank_reference_no?: string;
}

export class RescheduleChequeDto {
  @Matches(DATE, { message: 'due_date must be YYYY-MM-DD' })
  due_date!: string;
}
