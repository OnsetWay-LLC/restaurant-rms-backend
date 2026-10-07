import { IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';

/*
 * FR-HRM-007 — POST /hr/shift-swap-requests
 * target_shift_assignment_id: optional exchange (I take the colleague's
 * shift); without it the colleague covers my shift.
 */
export class CreateShiftSwapDto {
  @IsUUID()
  shift_assignment_id!: string;

  @IsUUID()
  target_employee_id!: string;

  @IsOptional()
  @IsUUID()
  target_shift_assignment_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}
