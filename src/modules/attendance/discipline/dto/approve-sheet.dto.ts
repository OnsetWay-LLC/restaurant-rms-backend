import { IsOptional, IsString, MaxLength } from 'class-validator';

/*
 * POST attendance/monthly-sheets/:id/(manager|hr)-approve - optional body.
 * `reason` is required only when the sheet shows scheduled days but no day
 * worked, and no approved leave or recorded absence explains it (G1).
 */
export class ApproveSheetDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}
