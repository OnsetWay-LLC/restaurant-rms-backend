import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsIn,
  IsInt,
  IsLatitude,
  IsLongitude,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

import { CHECK_IN_MODES } from '../attendance.types';
import type { CheckInMode } from '../attendance.types';

/*
 * PUT /attendance/branches/:branchId/settings (partial upsert).
 * allowed_ips: public IPs / CIDR ranges of the branch network
 * (e.g. "212.34.10.5" or "212.34.10.0/24").
 */
export class UpdateBranchSettingsDto {
  @IsOptional()
  @IsIn(CHECK_IN_MODES)
  check_in_mode?: CheckInMode;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ArrayUnique()
  @IsString({ each: true })
  @MaxLength(64, { each: true })
  allowed_ips?: string[];

  @IsOptional()
  @IsLatitude()
  center_lat?: number | null;

  @IsOptional()
  @IsLongitude()
  center_lng?: number | null;

  @IsOptional()
  @IsInt()
  @Min(10)
  @Max(5000)
  radius_meters?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(500)
  accuracy_margin_meters?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(240)
  late_grace_minutes?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(240)
  early_leave_grace_minutes?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1440)
  default_standard_minutes?: number;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(7)
  @ArrayUnique()
  @IsInt({ each: true })
  @Min(0, { each: true })
  @Max(6, { each: true })
  weekly_off_days?: number[];

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(600)
  overtime_min_threshold_minutes?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(1)
  @Max(10)
  normal_day_multiplier?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(1)
  @Max(10)
  weekly_off_multiplier?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(1)
  @Max(10)
  public_holiday_multiplier?: number;
}
