import { IsDateString, IsOptional, IsUUID } from 'class-validator';

/*
 * POST /attendance/daily-summaries/recompute — rebuilds the summaries
 * of a branch (or one employee) for up to 62 days; assigned days
 * without punches are flagged "absent".
 */
export class RecomputeSummariesDto {
  @IsUUID()
  branch_id!: string;

  @IsOptional()
  @IsUUID()
  employee_id?: string;

  @IsDateString({ strict: true })
  date_from!: string;

  @IsDateString({ strict: true })
  date_to!: string;
}
