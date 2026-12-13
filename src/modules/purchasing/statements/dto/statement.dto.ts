import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export class StatementLineDto {
  @IsOptional()
  @Matches(DATE_RE, { message: 'line_date must be YYYY-MM-DD' })
  line_date?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  reference?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  description?: string;

  @IsIn(['invoice', 'payment', 'credit'])
  kind!: 'invoice' | 'payment' | 'credit';

  /* always positive; the kind gives the direction */
  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0.0001)
  @Max(999999999999)
  amount!: number;
}

/*
 * POST /purchasing/statements — the frontend reads the supplier's
 * PDF / Excel / CSV and sends the rows (the backend stores and matches).
 */
export class ImportStatementDto {
  @IsUUID()
  supplier_id!: string;

  @Matches(DATE_RE, { message: 'statement_date must be YYYY-MM-DD' })
  statement_date!: string;

  @IsOptional()
  @Matches(DATE_RE, { message: 'period_from must be YYYY-MM-DD' })
  period_from?: string;

  @IsOptional()
  @Matches(DATE_RE, { message: 'period_to must be YYYY-MM-DD' })
  period_to?: string;

  /* the supplier's closing balance (what they say we owe) */
  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  closing_balance!: number;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(1000)
  @ValidateNested({ each: true })
  @Type(() => StatementLineDto)
  lines!: StatementLineDto[];
}

export class ListStatementsQueryDto {
  @IsOptional()
  @IsUUID()
  supplier_id?: string;

  @IsOptional()
  @IsIn(['imported', 'matched', 'closed'])
  status?: 'imported' | 'matched' | 'closed';

  @IsOptional()
  @Type(() => Number)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;
}

/* manual decision on a line the matcher could not settle */
export class ReviewStatementLineDto {
  @IsIn(['matched', 'pending_review'])
  match_status!: 'matched' | 'pending_review';

  @IsOptional()
  @IsString()
  @MaxLength(300)
  note?: string;

  /* optionally link the system document the line really belongs to */
  @IsOptional()
  @IsUUID()
  invoice_id?: string;

  @IsOptional()
  @IsUUID()
  payment_id?: string;

  @IsOptional()
  @IsUUID()
  return_id?: string;

  @IsOptional()
  @IsUUID()
  debit_note_id?: string;
}
