import { Matches } from 'class-validator';

/*
 * FR-HRM-015 — POST /hr/payroll-runs { period: "YYYY-MM" }
 */
export class CreatePayrollRunDto {
  @Matches(/^\d{4}-(0[1-9]|1[0-2])$/, { message: 'period must be YYYY-MM' })
  period!: string;
}
