import { IsBoolean, IsInt, IsOptional, Max, Min } from 'class-validator';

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
}
