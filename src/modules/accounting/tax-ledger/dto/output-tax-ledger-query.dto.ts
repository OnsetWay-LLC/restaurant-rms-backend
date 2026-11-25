import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsUUID,
  Matches,
  Max,
  Min,
} from 'class-validator';

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/* GET /accounting/tax-ledger/output */
export class OutputTaxLedgerQueryDto {
  @Matches(DATE, { message: 'from must be YYYY-MM-DD' })
  from!: string;

  @Matches(DATE, { message: 'to must be YYYY-MM-DD' })
  to!: string;

  /* the branch whose documents are listed */
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  /* the accounting book (default: the mother's) */
  @IsOptional()
  @IsUUID()
  book_branch_id?: string;

  @IsOptional()
  @IsIn(['json', 'csv'])
  format?: 'json' | 'csv';

  /* paging of the document list (the CSV is never paged) */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(500)
  page_size?: number;
}
