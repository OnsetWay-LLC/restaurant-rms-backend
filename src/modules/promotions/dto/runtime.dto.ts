import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

import { CHANNEL_CODES, MONEY_RE } from './promotion.dto';

const trim = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;
const upper = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim().toUpperCase() : value;
const toBool = ({ value }: { value: unknown }): unknown =>
  value === 'true' || value === true
    ? true
    : value === 'false' || value === false
      ? false
      : value;

/* ------------------------------ evaluate ---------------------------- */

export class CartLineDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  line_no?: number;

  @IsUUID()
  menu_item_id!: string;

  @IsOptional()
  @IsUUID()
  category_id?: string;

  @Matches(MONEY_RE)
  quantity!: string;

  @Matches(MONEY_RE)
  unit_price!: string;

  @IsOptional()
  @Matches(MONEY_RE)
  modifiers_total?: string;

  @IsOptional()
  @Matches(/^0(\.\d{1,4})?$|^1(\.0{1,4})?$/)
  tax_rate?: string;
}

export class EvaluateDto {
  @IsUUID()
  branch_id!: string;

  @IsOptional()
  @IsIn(CHANNEL_CODES)
  channel?: string;

  @IsOptional()
  @IsIn(['dine_in', 'takeaway', 'delivery', 'drive_thru', 'kiosk', 'qr_order'])
  order_type?: string;

  @IsOptional()
  @IsUUID()
  customer_id?: string;

  @IsOptional()
  @IsUUID()
  order_id?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => CartLineDto)
  lines?: CartLineDto[];

  @IsOptional()
  @IsDateString()
  opened_at?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @Transform(({ value }: { value: unknown }) =>
    Array.isArray(value)
      ? value.map((v: unknown) => upper({ value: v }))
      : value,
  )
  @IsString({ each: true })
  coupon_codes?: string[];

  @IsOptional()
  @Matches(MONEY_RE)
  delivery_fee?: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  payment_method?: string;

  @IsOptional()
  @IsBoolean()
  include_trace?: boolean;

  @IsOptional()
  @Matches(MONEY_RE)
  manual_discount_total?: string;
}

export class PreviewDto {
  @IsUUID()
  promotion_id!: string;

  @ValidateNested()
  @Type(() => EvaluateDto)
  cart!: EvaluateDto;
}

/* ------------------------------ coupons ----------------------------- */

export class CreateCouponDto {
  @IsOptional()
  @Transform(upper)
  @IsString()
  @Matches(/^[A-Z0-9][A-Z0-9_-]{2,59}$/)
  code?: string;

  @Transform(upper)
  @IsString()
  @MaxLength(60)
  promotion_code!: string;

  @IsIn(['single_use', 'multi_use', 'customer_specific'])
  coupon_kind!: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1000000)
  max_redemptions?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1000)
  max_per_customer?: number;

  @IsOptional()
  @IsUUID()
  customer_id?: string;

  @IsOptional()
  @IsDateString()
  valid_from?: string;

  @IsOptional()
  @IsDateString()
  valid_to?: string;
}

export class UpdateCouponDto {
  @IsOptional()
  @IsIn(['active', 'disabled'])
  status?: string;

  @IsOptional()
  @IsDateString()
  valid_to?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1000000)
  max_redemptions?: number;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  disabled_reason?: string;
}

export class CreateBatchDto {
  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(150)
  name!: string;

  @Transform(upper)
  @IsString()
  @MaxLength(60)
  promotion_code!: string;

  @IsOptional()
  @IsIn(['single_use', 'multi_use'])
  coupon_kind?: string;

  @IsInt()
  @Min(1)
  @Max(100000)
  count!: number;

  @IsOptional()
  @Transform(upper)
  @IsString()
  @Matches(/^[A-Z0-9]{0,12}$/)
  prefix?: string;

  @IsOptional()
  @IsInt()
  @Min(6)
  @Max(20)
  code_length?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1000000)
  max_redemptions?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1000)
  max_per_customer?: number;

  @IsOptional()
  @IsDateString()
  valid_from?: string;

  @IsOptional()
  @IsDateString()
  valid_to?: string;
}

export class ValidateCouponDto {
  @Transform(upper)
  @IsString()
  @MaxLength(60)
  code!: string;

  @IsUUID()
  branch_id!: string;

  @IsOptional()
  @IsIn(CHANNEL_CODES)
  channel?: string;

  @IsOptional()
  @IsUUID()
  customer_id?: string;

  @IsOptional()
  @IsUUID()
  order_id?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => CartLineDto)
  lines?: CartLineDto[];

  /* hold the code for this order for a few minutes */
  @IsOptional()
  @IsBoolean()
  reserve?: boolean;
}

export class RedeemCouponDto {
  @Transform(upper)
  @IsString()
  @MaxLength(60)
  code!: string;

  @IsUUID()
  order_id!: string;

  @IsOptional()
  @IsUUID()
  customer_id?: string;
}

export class ListCouponsQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(60)
  promotion_code?: string;

  @IsOptional()
  @IsString()
  status?: string;

  @IsOptional()
  @IsUUID()
  batch_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  q?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;
}

/* ---------------------- apply / commit / reverse -------------------- */

export class ApplyOrderDto {
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @Transform(({ value }: { value: unknown }) =>
    Array.isArray(value)
      ? value.map((v: unknown) => upper({ value: v }))
      : value,
  )
  @IsString({ each: true })
  coupon_codes?: string[];

  @IsOptional()
  @IsDateString()
  opened_at?: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  payment_method?: string;
}

export class ReverseOrderDto {
  @Transform(trim)
  @IsString()
  @MinLength(3)
  @MaxLength(300)
  reason!: string;
}

/* ----------------------------- simulation --------------------------- */

export class StartSimulationDto {
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  window_from!: string;

  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  window_to!: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @IsUUID('all', { each: true })
  branch_ids?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  channels?: string[];
}

/* ----------------------------- reporting ---------------------------- */

export class DateRangeQueryDto {
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  from?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  to?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsString()
  channel?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  version_no?: number;

  @IsOptional()
  @IsIn(['day', 'week', 'month'])
  granularity?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;
}

export class ListApplicationsQueryDto extends DateRangeQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(60)
  promotion_code?: string;

  @IsOptional()
  @IsUUID()
  promotion_id?: string;

  @IsOptional()
  @IsUUID()
  order_id?: string;

  @IsOptional()
  @IsUUID()
  customer_id?: string;

  @IsOptional()
  @IsIn(['pending', 'committed', 'reversed', 'reversal'])
  status?: string;
}

export class ListVariancesQueryDto extends DateRangeQueryDto {
  @IsOptional()
  @IsIn(['pending_review', 'accepted', 'disputed'])
  review_status?: string;
}

export class ReviewVarianceDto {
  @IsIn(['accepted', 'disputed'])
  review_status!: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  review_note?: string;
}

export class ListAlertsQueryDto {
  @IsOptional()
  @Transform(toBool)
  @IsBoolean()
  open_only?: boolean;
}

export class DiscountCapacityQueryDto {
  @IsUUID()
  order_id!: string;
}

export class SyncQueryDto {
  @IsUUID()
  branch_id!: string;
}
