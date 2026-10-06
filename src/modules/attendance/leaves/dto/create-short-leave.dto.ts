import {
  IsDateString,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
} from 'class-validator';

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/*
 * FR-ATT-010 — POST /attendance/short-leave-requests (hours).
 * Times are local branch times on request_date.
 */
export class CreateShortLeaveDto {
  @IsDateString({ strict: true })
  request_date!: string;

  @Matches(TIME, { message: 'start_time must be HH:MM' })
  start_time!: string;

  @Matches(TIME, { message: 'end_time must be HH:MM' })
  end_time!: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;

  @IsOptional()
  @IsUUID()
  employee_id?: string;
}
