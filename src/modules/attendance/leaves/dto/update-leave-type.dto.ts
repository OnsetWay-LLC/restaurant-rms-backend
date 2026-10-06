import {
  IsBoolean,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

/*
 * PATCH /attendance/leave-types/:id — max_consecutive_days null clears.
 * is_conversion_target: only one type (BR-ATT-26).
 */
export class UpdateLeaveTypeDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  name?: string;

  @IsOptional()
  @IsBoolean()
  is_paid?: boolean;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(365)
  annual_days?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(365)
  max_consecutive_days?: number | null;

  @IsOptional()
  @IsBoolean()
  allow_excess_as_deduction?: boolean;

  @IsOptional()
  @IsBoolean()
  counts_weekly_off?: boolean;

  @IsOptional()
  @IsBoolean()
  is_conversion_target?: boolean;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  sort_order?: number;
}
