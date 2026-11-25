import {
  IsBoolean,
  IsInt,
  IsNumber,
  IsOptional,
  Max,
  Min,
} from 'class-validator';

/*
 * FR-ATT-022 — carry-over policy of one leave type
 * (PUT /attendance/leave-types/:id/carry-over-policy).
 * carry_over_max_days omitted/null = carry the whole remaining balance.
 */
export class CarryOverPolicyDto {
  @IsBoolean()
  carry_over_enabled!: boolean;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(365)
  carry_over_max_days?: number | null;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(24)
  carry_over_expiry_months?: number;
}

/* POST /attendance/leave-rollover/run — year = the NEW year (default: current). */
export class RunRolloverDto {
  @IsOptional()
  @IsInt()
  @Min(2000)
  @Max(2100)
  year?: number;
}
