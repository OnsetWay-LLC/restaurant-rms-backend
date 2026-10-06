import { IsInt, IsNumber, IsOptional, IsUUID, Max, Min } from 'class-validator';

/*
 * POST /attendance/leave-entitlements/bulk — every employee who is not
 * terminated (in the branch, or in all branches of the user) gets the
 * balance; employees who already have it are skipped.
 */
export class BulkAllocateDto {
  @IsUUID()
  leave_type_id!: string;

  @IsInt()
  @Min(2000)
  @Max(2100)
  year!: number;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(365)
  allocated_days?: number;
}
