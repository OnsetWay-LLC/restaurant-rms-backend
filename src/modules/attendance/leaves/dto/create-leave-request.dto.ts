import {
  IsDateString,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';

/*
 * FR-ATT-019 — POST /attendance/leave-requests
 * employee_id: only HR (att.leave_request.hr_approve) may request for
 * someone else; empty = for yourself.
 */
export class CreateLeaveRequestDto {
  @IsUUID()
  leave_type_id!: string;

  @IsDateString({ strict: true })
  start_date!: string;

  @IsDateString({ strict: true })
  end_date!: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;

  @IsOptional()
  @IsUUID()
  employee_id?: string;
}
