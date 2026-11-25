import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';

import type { PlanType } from '../advances.types';

/*
 * HR approval with the repayment plan (FR-ADV-005 / 007 / 008):
 * - installments:   installments_count (1–60) monthly from first_due_month
 * - single_payment: all in first_due_month
 * - manual_cash:    no payroll deduction; repaid in cash
 */
export class HrApproveAdvanceDto {
  @IsIn(['installments', 'single_payment', 'manual_cash', 'percent_salary'])
  plan_type!: PlanType;

  @ValidateIf((dto: HrApproveAdvanceDto) => dto.plan_type === 'installments')
  @IsInt()
  @Min(1)
  @Max(60)
  installments_count?: number;

  /* percent_salary: percent of that month's salary each payroll (FR-ADV-006) */
  @ValidateIf((dto: HrApproveAdvanceDto) => dto.plan_type === 'percent_salary')
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(100)
  percent_of_salary?: number;

  @ValidateIf((dto: HrApproveAdvanceDto) => dto.plan_type !== 'manual_cash')
  @Matches(/^\d{4}-(0[1-9]|1[0-2])$/, {
    message: 'first_due_month must be YYYY-MM',
  })
  first_due_month?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}
