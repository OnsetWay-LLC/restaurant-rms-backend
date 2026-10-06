import {
  IsDateString,
  IsIn,
  IsInt,
  IsLatitude,
  IsLongitude,
  IsOptional,
  IsUUID,
  Max,
  Min,
} from 'class-validator';

import { PUNCH_DIRECTIONS } from '../attendance.types';
import type { PunchDirection } from '../attendance.types';

/*
 * FR-ATT-001 — POST /attendance/check-ins (the signed-in employee).
 * The server time is the official time (BR-ATT-01).
 * geo_lat / geo_lng are needed when the branch checks GPS.
 */
export class CreateCheckInDto {
  @IsIn(PUNCH_DIRECTIONS)
  direction!: PunchDirection;

  @IsOptional()
  @IsLatitude()
  geo_lat?: number;

  @IsOptional()
  @IsLongitude()
  geo_lng?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100000)
  geo_accuracy_meters?: number;

  @IsOptional()
  @IsDateString()
  client_occurred_at?: string;

  /*
   * Retry-safe: the same id returns the same punch.
   */
  @IsOptional()
  @IsUUID()
  client_generated_id?: string;
}
