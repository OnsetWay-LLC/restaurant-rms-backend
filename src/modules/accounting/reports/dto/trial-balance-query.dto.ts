import { Transform } from 'class-transformer';
import { IsBoolean, IsIn, IsOptional, IsUUID, Matches } from 'class-validator';

import { CLOSING_MODES } from './closing-mode';
import type { ClosingMode } from './closing-mode';

const toBoolean = ({ value }: { value: unknown }): unknown =>
  value === 'true' ? true : value === 'false' ? false : value;

/*
 * FR-ACC-012 — GET /accounting/trial-balance
 * Without `from`: everything up to `to` (no opening columns).
 * `to` defaults to today (restaurant timezone).
 */
export class TrialBalanceQueryDto {
  /* ACC-ENT: the book (branch); default = the mother */
  @IsOptional()
  @IsUUID()
  book_branch_id?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'from must be YYYY-MM-DD' })
  from?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'to must be YYYY-MM-DD' })
  to?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  /* after_closing (default): the closing entry counts; before_closing: left out */
  @IsOptional()
  @IsIn(CLOSING_MODES)
  closing_mode?: ClosingMode;

  /*
   * Hide accounts whose six amounts are all zero.
   */
  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  hide_zero?: boolean;
}
