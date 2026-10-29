import { IsBoolean, IsIn, IsObject, IsOptional } from 'class-validator';

import { BOOK_MODES } from '../../accounting.constants';
import type { BookMode } from '../../accounting.constants';

/*
 * POST /accounting/books/:branchId/initialize — the CFO opens the
 * chart of an entity (once; the mode never changes).
 * - mode: required for the mother; a branch takes the mother's mode
 *   when it is not sent.
 * - root_codes (scratch): the level-1 number of every type,
 *   { "1": "100", "2": "200", "3": "300", "4": "400", "5": "500",
 *     "6": "600", "9": "900" }.
 * - copy_from_mother (branch; mother semi or scratch): a linked copy
 *   of the mother's chart, with the mother's mode.
 */
export class InitializeBookDto {
  @IsOptional()
  @IsIn([...BOOK_MODES])
  mode?: BookMode;

  @IsOptional()
  @IsObject()
  root_codes?: Record<string, string>;

  @IsOptional()
  @IsBoolean()
  copy_from_mother?: boolean;
}

export class UpdateBookDto {
  @IsOptional()
  @IsIn(['per_branch', 'per_drawer'])
  cash_account_mode?: 'per_branch' | 'per_drawer';
}
