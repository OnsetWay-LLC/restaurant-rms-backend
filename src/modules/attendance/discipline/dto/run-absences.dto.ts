import { IsDateString, IsUUID } from 'class-validator';

/*
 * FR-ATT-023 — POST /attendance/absences/run (end-of-day job run by
 * hand until a scheduler exists). Days before today only, max 62 days.
 */
export class RunAbsencesDto {
  @IsUUID()
  branch_id!: string;

  @IsDateString({ strict: true })
  date_from!: string;

  @IsDateString({ strict: true })
  date_to!: string;
}
