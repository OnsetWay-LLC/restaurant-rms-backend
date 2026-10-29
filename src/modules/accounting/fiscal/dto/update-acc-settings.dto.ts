import { IsBoolean, IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';

/*
 * PUT /accounting/settings
 */
export class UpdateAccSettingsDto {
  /*
   * 1 = January … 12 = December. Locked once periods exist.
   */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(12)
  fiscal_year_start_month?: number;

  /*
   * BR-ACC-09 — allow the creator of a manual entry to approve it.
   */
  @IsOptional()
  @IsBoolean()
  allow_self_approval?: boolean;

  /*
   * ACC-ENT — payroll prepared at the mother:
   * branch → each branch's book carries its salaries (against 2105);
   * mother → the whole payroll stays in the mother's book.
   */
  @IsOptional()
  @IsIn(['branch', 'mother'])
  payroll_posting_mode?: 'branch' | 'mother';

  /*
   * Mother ↔ branch current accounts (1108 / 2105) move only through
   * automatic postings and transfers. When on, manual entries that
   * touch them are refused (CURRENT_ACCOUNT_PROTECTED).
   */
  @IsOptional()
  @IsBoolean()
  protect_current_accounts?: boolean;
}
