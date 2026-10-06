import { Type } from 'class-transformer';
import {
  IsDateString,
  IsIn,
  IsInt,
  IsOptional,
  IsUUID,
  Max,
  Min,
} from 'class-validator';

/*
 * FR-ATT-002 — GET /attendance/daily-summaries
 */
export class ListSummariesQueryDto {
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

  @IsOptional()
  @IsIn(['computed', 'flagged_for_review'])
  status?: 'computed' | 'flagged_for_review';

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}
