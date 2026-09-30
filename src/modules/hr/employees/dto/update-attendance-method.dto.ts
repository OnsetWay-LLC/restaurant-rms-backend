import { IsIn } from 'class-validator';

import { ATTENDANCE_METHODS } from '../employees.types';
import type { AttendanceMethod } from '../employees.types';

/*
 * FR-HRM-005 — PATCH /hr/employees/:id/attendance-method
 */
export class UpdateAttendanceMethodDto {
  @IsIn(ATTENDANCE_METHODS)
  attendance_method!: AttendanceMethod;
}
