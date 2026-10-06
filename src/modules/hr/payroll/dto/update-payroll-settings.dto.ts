import { IsInt, IsNumber, IsOptional, Max, Min } from 'class-validator';

/*
 * PUT /hr/payroll-settings — day value = base / day_divisor,
 * hour value = day value / hours_per_day.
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
}
