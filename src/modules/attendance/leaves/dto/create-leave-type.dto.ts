import {
  IsBoolean,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

/*
 * FR-ATT-017 — POST /attendance/leave-types
 */
export class CreateLeaveTypeDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  name!: string;

  @IsOptional()
  @Matches(/^[A-Za-z0-9_]{2,30}$/, {
    message: 'code may contain letters, digits and "_" (2–30)',
  })
  code?: string;

  @IsOptional()
  @IsBoolean()
  is_paid?: boolean;

  /*
   * Default yearly days used when HR allocates balances.
   */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(365)
  annual_days?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(365)
  max_consecutive_days?: number;

  @IsOptional()
  @IsBoolean()
  allow_excess_as_deduction?: boolean;

  @IsOptional()
  @IsBoolean()
  counts_weekly_off?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  sort_order?: number;
}
