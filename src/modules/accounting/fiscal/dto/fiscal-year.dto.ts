import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

/*
 * POST /accounting/fiscal-years/:year/close-requests
 * One book (entity) is closed at a time.
 */
export class RequestYearCloseDto {
  @IsUUID()
  book_branch_id!: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

/* reject / request-reopen: a reason is always recorded */
export class YearCloseReasonDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason!: string;
}

/*
 * GET /accounting/fiscal-year-closes
 */
export class ListYearClosesQueryDto {
  @IsOptional()
  @IsUUID()
  book_branch_id?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(2000)
  @Max(2200)
  fiscal_year?: number;

  @IsOptional()
  @IsIn([
    'requested',
    'rejected',
    'closed',
    'reopen_requested',
    'reopened',
    'cancelled',
  ])
  status?: string;
}

/*
 * GET /accounting/fiscal-years/:year/close-checklist
 */
export class YearCloseChecklistQueryDto {
  @IsUUID()
  book_branch_id!: string;
}

/*
 * GET /accounting/opening-balances
 */
export class OpeningBalancesQueryDto {
  @Type(() => Number)
  @IsInt()
  @Min(2000)
  @Max(2200)
  fiscal_year!: number;

  @IsUUID()
  book_branch_id!: string;
}
