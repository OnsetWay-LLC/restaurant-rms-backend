import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

/*
 * PUT /purchasing/settings — every field optional.
 */
export class UpdatePurchaseSettingsDto {
  /* max invoice price difference vs the order price, % */
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  price_tolerance_pct?: number;

  /* max invoiced quantity above the received quantity, % */
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  qty_tolerance_pct?: number;

  /* receiving more than the order, % of the ordered quantity */
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  over_receipt_pct?: number;

  /* true: an invoice outside the tolerance is blocked until overridden */
  @IsOptional()
  @IsBoolean()
  block_unmatched_invoice?: boolean;

  /* P2: true allows a goods receipt dated after today (default false: rejected with RECEIPT_DATE_IN_FUTURE) */
  @IsOptional()
  @IsBoolean()
  allow_future_receipt_date?: boolean;

  /* true: receipts and invoices must reference a purchase order */
  @IsOptional()
  @IsBoolean()
  require_po?: boolean;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(365)
  default_payment_terms_days?: number;

  /* FR-PUR-011 — max invoice difference per line in money (absolute) */
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  tolerance_amount?: number;

  /* FR-PUR-008 — over-receipt needs an exceptional approval (else rejected) */
  @IsOptional()
  @IsBoolean()
  over_receipt_requires_approval?: boolean;

  /* BR-PUR-07 — a return without a receipt needs a manager's approval */
  @IsOptional()
  @IsBoolean()
  unlinked_return_requires_approval?: boolean;

  /* BR-PUR-04 — awarding a quote above this total needs a justification note (0 = off) */
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  award_justification_threshold?: number;

  /* FR-PUR-004 — days the supplier's RFQ response link stays valid */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(90)
  rfq_link_valid_days?: number;

  /* FR-PUR-009 — every receipt must be inspected before posting */
  @IsOptional()
  @IsBoolean()
  qc_required?: boolean;

  /* default purchase tax group of the restaurant (empty string clears it) */
  @IsOptional()
  @IsString()
  @MaxLength(40)
  default_tax_group_code?: string;
}
