import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsOptional,
  IsUUID,
  Matches,
  MaxLength,
} from 'class-validator';

import { ACCOUNT_TYPES } from '../../accounting.constants';
import type { AccountType } from '../../accounting.constants';

import { CLOSING_MODES } from './closing-mode';
import type { ClosingMode } from './closing-mode';

const toBoolean = ({ value }: { value: unknown }): unknown =>
  value === 'true' ? true : value === 'false' ? false : value;

/*
 * GET /accounting/general-ledger — every account of a book with its
 * opening balance, period debit / credit and closing balance.
 */
export class LedgerOverviewQueryDto {
  /* the book (branch); default = the mother */
  @IsOptional()
  @IsUUID()
  book_branch_id?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'from must be YYYY-MM-DD' })
  from?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'to must be YYYY-MM-DD' })
  to?: string;

  /* a line tag: branch analysis, not a book (see report_kind) */
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsIn(ACCOUNT_TYPES)
  account_type?: AccountType;

  /* account code range, inclusive, compared as text (codes are fixed-width per level) */
  @IsOptional()
  @Matches(/^\d{1,12}$/, { message: 'code_from must be digits' })
  code_from?: string;

  @IsOptional()
  @Matches(/^\d{1,12}$/, { message: 'code_to must be digits' })
  code_to?: string;

  /* a text in the account code or name */
  @IsOptional()
  @MaxLength(100)
  search?: string;

  /* hide accounts whose opening, period and closing are all zero (default false) */
  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  hide_zero?: boolean;

  /* false: leaf (postable) accounts only (default true) */
  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  include_headers?: boolean;

  @IsOptional()
  @IsIn(CLOSING_MODES)
  closing_mode?: ClosingMode;
}
