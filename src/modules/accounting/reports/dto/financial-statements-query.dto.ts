import { Transform } from 'class-transformer';
import { IsBoolean, IsOptional, IsUUID, Matches } from 'class-validator';

const toBoolean = ({ value }: { value: unknown }): unknown =>
  value === 'true' ? true : value === 'false' ? false : value;

const DATE_MESSAGE = 'must be YYYY-MM-DD';

/*
 * GET /accounting/reports/income-statement
 * `from` empty = all history; `to` empty = today.
 */
export class IncomeStatementQueryDto {
  /* ACC-ENT: the book (branch); default = the mother */
  @IsOptional()
  @IsUUID()
  book_branch_id?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: `from ${DATE_MESSAGE}` })
  from?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: `to ${DATE_MESSAGE}` })
  to?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  hide_zero?: boolean;
}

/*
 * GET /accounting/reports/balance-sheet — as_of empty = today.
 */
export class BalanceSheetQueryDto {
  @IsOptional()
  @IsUUID()
  book_branch_id?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: `as_of ${DATE_MESSAGE}` })
  as_of?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  hide_zero?: boolean;
}

/*
 * Statements over a period: cash flow, changes in equity, tax return.
 */
export class PeriodReportQueryDto {
  @IsOptional()
  @IsUUID()
  book_branch_id?: string;

  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: `from ${DATE_MESSAGE}` })
  from!: string;

  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: `to ${DATE_MESSAGE}` })
  to!: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  hide_zero?: boolean;
}
