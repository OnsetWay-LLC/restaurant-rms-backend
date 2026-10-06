import { IsDateString, IsUUID } from 'class-validator';

/*
 * FR-ATT-005 — POST /attendance/shift-assignments
 */
export class CreateShiftAssignmentDto {
  @IsUUID()
  employee_id!: string;

  @IsUUID()
  shift_template_id!: string;

  @IsDateString({ strict: true })
  work_date!: string;
}
