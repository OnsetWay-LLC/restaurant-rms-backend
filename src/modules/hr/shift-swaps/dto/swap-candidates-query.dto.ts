import { IsUUID } from 'class-validator';

/*
 * GET /hr/shift-swap-requests/candidates — colleagues for my shift.
 */
export class SwapCandidatesQueryDto {
  @IsUUID()
  shift_assignment_id!: string;
}
