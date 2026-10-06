import { IsIn, IsOptional, IsUUID, Matches } from 'class-validator';

import type { SheetStatus } from '../discipline.types';

export class ListSheetsQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsUUID()
  employee_id?: string;

  @Matches(/^\d{4}-(0[1-9]|1[0-2])$/, { message: 'period must be YYYY-MM' })
  period!: string;

  @IsOptional()
  @IsIn(['draft', 'manager_approved', 'approved'])
  status?: SheetStatus;
}
