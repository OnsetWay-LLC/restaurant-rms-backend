import { Type } from 'class-transformer';
import {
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

/* FR-PUR-016 — one line (or part of it) to convert */
export class ConvertRequestLineDto {
  @IsUUID()
  request_line_id!: string;

  /* at most what is still open on the line (requested − already converted) */
  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0.0001)
  qty!: number;
}

/*
 * POST /purchasing/purchase-requests/:id/actions/convert — the approved
 * request becomes a DRAFT purchase order for this supplier (prices are
 * filled on the order).
 */
export class ConvertPurchaseRequestDto {
  @IsUUID()
  supplier_id!: string;

  /*
   * FR-PUR-016 — partial conversion: only these lines / quantities go to
   * this supplier's order; the rest stays open for another supplier.
   * Left out: everything still open is converted.
   */
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => ConvertRequestLineDto)
  lines?: ConvertRequestLineDto[];

  /* default: the warehouse of the request */
  @IsOptional()
  @IsUUID()
  warehouse_id?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'expected_date must be YYYY-MM-DD',
  })
  expected_date?: string;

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
}
