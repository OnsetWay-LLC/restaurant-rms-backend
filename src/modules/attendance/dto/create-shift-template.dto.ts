import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

import type { BreakType } from '../attendance.types';

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/*
 * FR-ATT-005 — POST /attendance/shift-templates
 * end_time ≤ start_time means the shift ends the next day (night shift).
 * standard_minutes defaults to the shift length minus an unpaid break.
 */
export class CreateShiftTemplateDto {
  @IsUUID()
  branch_id!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  name!: string;

  @Matches(TIME, { message: 'start_time must be HH:MM' })
  start_time!: string;

  @Matches(TIME, { message: 'end_time must be HH:MM' })
  end_time!: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(7)
  @ArrayUnique()
  @IsInt({ each: true })
  @Min(0, { each: true })
  @Max(6, { each: true })
  days_of_week?: number[];

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1440)
  standard_minutes?: number;

  @IsOptional()
  @IsIn(['paid', 'unpaid'])
  break_type?: BreakType;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(240)
  break_max_minutes?: number;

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
}
