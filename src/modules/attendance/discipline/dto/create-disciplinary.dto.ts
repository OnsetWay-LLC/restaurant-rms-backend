import {
  IsBoolean,
  IsIn,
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

import type { ActionCategory } from '../discipline.types';

/*
 * FR-HRM-009 — POST /hr/disciplinary-actions
 * category: warning | written_warning (no money), deduction (penalty),
 * bonus (incentive). deduction / bonus need amount (money) or days
 * (salary days). period: payroll month "YYYY-MM" (default: this month).
 */
export class CreateDisciplinaryDto {
  @IsUUID()
  employee_id!: string;

  @IsIn(['warning', 'written_warning', 'deduction', 'bonus'])
  category!: ActionCategory;

  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason!: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  @Max(1000000)
  amount?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(31)
  days?: number;

  @IsOptional()
  @Matches(/^\d{4}-(0[1-9]|1[0-2])$/, { message: 'period must be YYYY-MM' })
  period?: string;

  /*
   * Bonus only: a recurring incentive is part of the social security
   * base (project decision).
   */
  @IsOptional()
  @IsBoolean()
  is_recurring?: boolean;
}
