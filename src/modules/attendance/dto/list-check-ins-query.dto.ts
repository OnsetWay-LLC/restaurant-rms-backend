import { IsDateString, IsOptional, IsUUID } from 'class-validator';

/*
 * GET /attendance/check-ins — date range up to 62 days.
 */
export class ListCheckInsQueryDto {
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
