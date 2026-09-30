import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsDateString,
  IsIBAN,
  IsIn,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUrl,
  IsUUID,
  Length,
  MaxLength,
  Min,
} from 'class-validator';

import { ATTENDANCE_METHODS, EMPLOYMENT_STATUSES } from '../employees.types';
import type { AttendanceMethod, EmploymentStatus } from '../employees.types';

import { normalizeIban } from './employee-dto.helpers';

/*
 * FR-HRM-001 — PATCH /hr/employees/:id (partial).
 * termination_date is required when employment_status = terminated.
 * position_id may be sent as null to clear it.
 */
export class UpdateEmployeeDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  full_name?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(50)
  national_id?: string;

  @IsOptional()
  @IsDateString({ strict: true })
  hire_date?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsIn(EMPLOYMENT_STATUSES)
  employment_status?: EmploymentStatus;

  @IsOptional()
  @IsDateString({ strict: true })
  termination_date?: string;

  @IsOptional()
  @IsDateString({ strict: true })
  date_of_birth?: string;

  @IsOptional()
  @IsString()
  @MaxLength(10)
  gender?: string;

  @IsOptional()
  @IsString()
  @MaxLength(50)
  nationality?: string;

  @IsOptional()
  @IsUUID()
  position_id?: string | null;

  @IsOptional()
  @IsIn(ATTENDANCE_METHODS)
  attendance_method?: AttendanceMethod;

  @IsOptional()
  @IsBoolean()
  social_security_enrolled?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  bank_name?: string;

  /*
   * FR-HRM-017 — an IBAN with invalid syntax is rejected when the
   * employee file is saved.
   */
  @IsOptional()
  @Transform(normalizeIban)
  @IsIBAN()
  bank_iban?: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0)
  base_salary?: number;

  @IsOptional()
  @IsString()
  @Length(3, 3)
  currency_code?: string;

  @IsOptional()
  @IsUrl({ require_tld: false })
  @MaxLength(2000)
  photo_url?: string;
}
