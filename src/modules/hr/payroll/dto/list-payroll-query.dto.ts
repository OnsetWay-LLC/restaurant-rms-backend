import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';

import type { PayrollStatus } from '../payroll.types';

export class ListPayrollQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(2000)
  @Max(2100)
  year?: number;

  @IsOptional()
  @IsIn(['draft', 'pending_approval', 'posted', 'cancelled'])
  status?: PayrollStatus;
}
