import { Transform } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

const DATE = /^\d{4}-\d{2}-\d{2}$/;

export class TaxCalendarQueryDto {
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? Number(value) : value,
  )
  @IsInt()
  @Min(2000)
  @Max(2100)
  year!: number;

  @IsString()
  @Matches(/^[A-Z][A-Z0-9_]{1,39}$/)
  template_code!: string;

  @IsOptional()
  @IsUUID()
  book_branch_id?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;
}

export class RecordPaymentDto {
  @Matches(/^\d{1,14}(\.\d{1,4})?$/, {
    message: 'amount must be a positive number with up to 4 decimals',
  })
  amount!: string;

  @Matches(DATE, { message: 'paid_on must be YYYY-MM-DD' })
  paid_on!: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  reference?: string;
}

export class ReleaseLockDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(300)
  reason!: string;
}

export class LockCheckQueryDto {
  @Matches(DATE, { message: 'date must be YYYY-MM-DD' })
  date!: string;

  @IsOptional()
  @IsUUID()
  book_branch_id?: string;
}

export class ListLocksQueryDto {
  @IsOptional()
  @IsUUID()
  book_branch_id?: string;

  @IsOptional()
  @IsIn(['active', 'released', 'all'])
  state?: 'active' | 'released' | 'all';
}

export class ReconciliationQueryDto {
  @IsString()
  @Matches(/^[A-Z][A-Z0-9_]{1,39}$/)
  form!: string;

  @Matches(DATE, { message: 'from must be YYYY-MM-DD' })
  from!: string;

  @Matches(DATE, { message: 'to must be YYYY-MM-DD' })
  to!: string;

  @IsOptional()
  @IsUUID()
  book_branch_id?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;
}

export class DiffQueryDto {
  /* the return to compare with (default: the return this one amends) */
  @IsOptional()
  @IsUUID()
  against?: string;
}

export class ReturnOutputQueryDto {
  @IsOptional()
  @IsIn(['pdf', 'xlsx', 'docx', 'csv', 'html'])
  format?: 'pdf' | 'xlsx' | 'docx' | 'csv' | 'html';

  @IsOptional()
  @IsIn(['ar', 'en'])
  lang?: 'ar' | 'en';

  @IsOptional()
  @IsIn(['portrait', 'landscape'])
  orientation?: 'portrait' | 'landscape';

  @IsOptional()
  @Transform(
    ({ value }: { value: unknown }) => value === 'true' || value === true,
  )
  autoprint?: boolean;

  @IsOptional()
  @Transform(
    ({ value }: { value: unknown }) => value === 'true' || value === true,
  )
  allow_html_fallback?: boolean;

  /* the screen: the form with the boxes only (default) or the full file with warnings, sources and reconciliation sheets */
  @IsOptional()
  @IsIn(['form', 'full'])
  detail?: 'form' | 'full';
}
