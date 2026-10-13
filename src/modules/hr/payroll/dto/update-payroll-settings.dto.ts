import {
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  Max,
  Min,
} from 'class-validator';

/*
 * PUT /hr/payroll-settings — day value = base / day_divisor,
 * hour value = day value / hours_per_day.
 * eos_*: end-of-service gratuity formula
 *   (basis ÷ day_divisor) × eos_days_per_year × years of service;
 *   nothing below eos_min_service_months; partial years prorated or not.
 */
export class UpdatePayrollSettingsDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(31)
  day_divisor?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(1)
  @Max(24)
  hours_per_day?: number;

  @IsOptional()
  @IsIn(['base_salary', 'base_plus_allowances'])
  eos_basis?: 'base_salary' | 'base_plus_allowances';

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(365)
  eos_days_per_year?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(600)
  eos_min_service_months?: number;

  @IsOptional()
  @IsBoolean()
  eos_prorate_partial_year?: boolean;
}
