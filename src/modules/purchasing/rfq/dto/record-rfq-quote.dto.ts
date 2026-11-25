import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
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

export class RfqQuoteLineDto {
  @IsUUID()
  rfq_line_id!: string;

  /* price of ONE requested unit, without tax */
  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0)
  unit_price!: number;

  /*
   * optional: when empty the server takes the supplier agreement's group,
   * else the restaurant's default purchase tax group
   */
  @IsOptional()
  @IsString()
  @MaxLength(40)
  tax_group_code?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(365)
  lead_time_days?: number;
}

/*
 * POST /purchasing/rfqs/:id/quotes — one supplier's answer. Sending it
 * again for the same supplier replaces the previous quote.
 */
export class RecordRfqQuoteDto {
  @IsUUID()
  supplier_id!: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'valid_until must be YYYY-MM-DD' })
  valid_until?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(365)
  payment_terms_days?: number;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;

  /*
   * Optional when the supplier attached a file (a quote by file only);
   * with neither lines nor a file: 422 RFQ_QUOTE_EMPTY.
   */
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(300)
  @ValidateNested({ each: true })
  @Type(() => RfqQuoteLineDto)
  lines?: RfqQuoteLineDto[];

  /* total of a file-only quote (informative) */
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0)
  total_amount?: number;
}

export class AwardRfqDto {
  @IsUUID()
  quote_id!: string;
}

export class AwardLineDto {
  @IsUUID()
  rfq_line_id!: string;

  /* the quote that wins this line */
  @IsUUID()
  quote_id!: string;
}

export class NotAwardedLineDto {
  @IsUUID()
  rfq_line_id!: string;

  @IsString()
  @MaxLength(500)
  note!: string;
}

/*
 * FR-PUR-005 — POST /purchasing/rfqs/:id/actions/award-lines
 * Each line may go to a different supplier (one draft purchase order per
 * supplier); a line can also be closed as not awarded (with a note).
 * Lines not mentioned stay open. justification is required when the
 * awarded total is above the purchasing setting award_justification_threshold.
 */
export class AwardLinesDto {
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => AwardLineDto)
  awards?: AwardLineDto[];

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => NotAwardedLineDto)
  not_awarded?: NotAwardedLineDto[];

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  justification?: string;
}
