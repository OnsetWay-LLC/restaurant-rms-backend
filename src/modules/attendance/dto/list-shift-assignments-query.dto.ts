import { IsDateString, IsOptional, IsUUID } from 'class-validator';

/*
 * GET /attendance/shift-assignments — date range up to 62 days.
 */
export class ListShiftAssignmentsQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsUUID()
  employee_id?: string;

  @IsDateString({ strict: true })
  date_from!: string;

  @IsDateString({ strict: true })
  date_to!: string;
}
