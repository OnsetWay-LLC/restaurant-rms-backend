import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

import { EMPLOYMENT_STATUSES } from '../employees.types';
import type { EmploymentStatus } from '../employees.types';

/*
 * FR-HRM-001 — GET /hr/employees
 * SRS query: branch_id, employment_status, page, limit.
 */
export class ListEmployeesQueryDto {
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

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsIn(EMPLOYMENT_STATUSES)
  employment_status?: EmploymentStatus;

  @IsOptional()
  @IsUUID()
  position_id?: string;

  /*
   * Partial match on full_name, employee_code or national_id.
   */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;
}
