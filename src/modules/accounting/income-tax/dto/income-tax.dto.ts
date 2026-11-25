import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  ValidateNested,
} from 'class-validator';

import { ADJUSTMENT_KINDS } from '../income-tax-calc';
import type { AdjustmentKind } from '../income-tax-calc';

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MONEY = /^\d{1,14}(\.\d{1,4})?$/;
/* a percent: 0 - 100 with up to 4 decimals (the range is checked in the service) */
const PERCENT = /^\d{1,3}(\.\d{1,4})?$/;

export class IncomeTaxBookQueryDto {
  /* the book (branch); default = the mother */
  @IsOptional()
  @IsUUID()
  book_branch_id?: string;
}

export class UpdateIncomeTaxSettingsDto {
  @IsOptional()
  @IsUUID()
  book_branch_id?: string;

  /* percent, e.g. "20" */
  @Matches(PERCENT, { message: 'income_tax_rate must be a percent' })
  income_tax_rate!: string;

  /* percent; send "0" (or leave out) for none */
  @IsOptional()
  @Matches(PERCENT, { message: 'national_contribution_rate must be a percent' })
  national_contribution_rate?: string;
}

export class IncomeTaxAdjustmentDto {
  /* add_back: an expense the tax law does not allow; deduction: exempt income or an extra allowance */
  @IsIn(ADJUSTMENT_KINDS)
  kind!: AdjustmentKind;

  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  label!: string;

  @Matches(MONEY, { message: 'amount must be a positive number' })
  amount!: string;
}

/* POST /accounting/income-tax/calculate and PUT /accounting/income-tax/draft */
export class IncomeTaxInputDto {
  @IsOptional()
  @IsUUID()
  book_branch_id?: string;

  @Matches(DATE, { message: 'from must be YYYY-MM-DD' })
  from!: string;

  @Matches(DATE, { message: 'to must be YYYY-MM-DD' })
  to!: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => IncomeTaxAdjustmentDto)
  adjustments?: IncomeTaxAdjustmentDto[];

  /* losses of earlier periods the law lets this period use */
  @IsOptional()
  @Matches(MONEY, { message: 'loss_carried_forward must be a number' })
  loss_carried_forward?: string;

  /* tax already paid / withheld for this period */
  @IsOptional()
  @Matches(MONEY, { message: 'advance_payments must be a number' })
  advance_payments?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}

export class ListIncomeTaxReturnsQueryDto {
  @IsOptional()
  @IsUUID()
  book_branch_id?: string;
}

export class VoidIncomeTaxReturnDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(300)
  reason!: string;
}
