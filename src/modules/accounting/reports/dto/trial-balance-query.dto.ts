import { Transform } from 'class-transformer';
import { IsBoolean, IsOptional, IsUUID, Matches } from 'class-validator';

const toBoolean = ({ value }: { value: unknown }): unknown =>
  value === 'true' ? true : value === 'false' ? false : value;

/*
 * FR-ACC-012 — GET /accounting/trial-balance
 * Without `from`: everything up to `to` (no opening columns).
 * `to` defaults to today (restaurant timezone).
 */
export class TrialBalanceQueryDto {
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'from must be YYYY-MM-DD' })
  from?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'to must be YYYY-MM-DD' })
  to?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  /*
   * Hide accounts whose six amounts are all zero.
   */
  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  hide_zero?: boolean;
}
