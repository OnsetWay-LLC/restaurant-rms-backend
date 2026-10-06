import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsDateString,
  IsUUID,
} from 'class-validator';

/*
 * POST /attendance/shift-assignments/bulk — every day in the range
 * whose weekday is in the template days_of_week (max 62 days).
 * Conflicts are skipped and reported, the rest is created.
 */
export class BulkShiftAssignmentDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ArrayUnique()
  @IsUUID('all', { each: true })
  employee_ids!: string[];

  @IsUUID()
  shift_template_id!: string;

  @IsDateString({ strict: true })
  date_from!: string;

  @IsDateString({ strict: true })
  date_to!: string;
}
