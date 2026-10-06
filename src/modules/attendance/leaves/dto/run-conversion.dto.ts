import { IsUUID, Matches } from 'class-validator';

/*
 * FR-ATT-014 / 016 — POST /attendance/short-leave-conversion/run
 */
export class RunConversionDto {
  @IsUUID()
  branch_id!: string;

  @Matches(/^\d{4}-(0[1-9]|1[0-2])$/, { message: 'period must be YYYY-MM' })
  period!: string;
}
