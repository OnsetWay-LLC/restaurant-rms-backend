import {
  IsDateString,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';

import { PUNCH_DIRECTIONS } from '../attendance.types';
import type { PunchDirection } from '../attendance.types';

/*
 * FR-ATT-004 — POST /attendance/correction-requests (own attendance).
 * check_in_id: the punch to replace; empty = add a missing punch.
 * Window: 7 days after work_date (BR-ATT-06).
 */
export class CreateCorrectionDto {
  @IsDateString({ strict: true })
  work_date!: string;

  @IsIn(PUNCH_DIRECTIONS)
  requested_direction!: PunchDirection;

  @IsDateString()
  requested_time!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason!: string;

  @IsOptional()
  @IsUUID()
  check_in_id?: string;
}
