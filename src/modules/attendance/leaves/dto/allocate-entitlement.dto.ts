import { IsInt, IsNumber, IsOptional, IsUUID, Max, Min } from 'class-validator';

/*
 * FR-ATT-018 — POST /attendance/leave-entitlements
 * allocated_days defaults to the leave type annual_days.
 */
export class AllocateEntitlementDto {
  @IsUUID()
  employee_id!: string;

  @IsUUID()
  leave_type_id!: string;

  @IsInt()
  @Min(2000)
  @Max(2100)
  year!: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(365)
  allocated_days?: number;
}
