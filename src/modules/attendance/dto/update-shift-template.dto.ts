import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

import type { BreakType } from '../attendance.types';

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/*
 * PATCH /attendance/shift-templates/:id — new times apply to new
 * assignments only (existing ones keep their planned times).
 * null clears break_max_minutes and the grace overrides.
 */
export class UpdateShiftTemplateDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  name?: string;

  @IsOptional()
  @Matches(TIME, { message: 'start_time must be HH:MM' })
  start_time?: string;

  @IsOptional()
  @Matches(TIME, { message: 'end_time must be HH:MM' })
  end_time?: string;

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
  break_max_minutes?: number | null;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(240)
  late_grace_minutes?: number | null;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(240)
  early_leave_grace_minutes?: number | null;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;
}
