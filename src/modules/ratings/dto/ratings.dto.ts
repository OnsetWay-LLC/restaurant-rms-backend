import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEmail,
  IsIn,
  IsInt,
  IsISO8601,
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

import { RATING_STATUSES } from '../ratings.constants';

export class ItemRatingDto {
  @IsUUID()
  item_id!: string;

  @IsInt()
  @Min(1)
  @Max(5)
  rating!: number;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  comment?: string;
}

/* the form a customer (or staff for the customer) fills in */
export class SubmitRatingDto {
  @IsInt()
  @Min(1)
  @Max(5)
  overall!: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(5)
  food?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(5)
  service?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(5)
  ambiance?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(5)
  waiter?: number;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  comment?: string;

  @IsOptional()
  @IsString()
  @MaxLength(150)
  customer_name?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\+?\d{6,19}$/)
  customer_phone?: string;

  @IsOptional()
  @IsEmail()
  @MaxLength(150)
  customer_email?: string;

  /* a rating of each dish the customer wants to rate (one per item) */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => ItemRatingDto)
  items?: ItemRatingDto[];

  @IsOptional()
  @IsString()
  @MaxLength(100)
  device_fingerprint?: string;
}

/* staff entered: names the order (and optionally the customer) */
export class StaffRatingDto extends SubmitRatingDto {
  @IsUUID()
  order_id!: string;

  @IsOptional()
  @IsUUID()
  customer_id?: string;
}

export class CreateLinkDto {
  @IsUUID()
  order_id!: string;

  /* give an expired link a new validity period */
  @IsOptional()
  @IsBoolean()
  renew?: boolean;
}

export class ListRatingsQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsISO8601()
  from?: string;

  @IsOptional()
  @IsISO8601()
  to?: string;

  @IsOptional()
  @IsIn(RATING_STATUSES)
  status?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(5)
  min_rating?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(5)
  max_rating?: number;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  channel?: string;

  @IsOptional()
  @IsUUID()
  waiter_id?: string;

  @IsOptional()
  @IsUUID()
  item_id?: string;

  @IsOptional()
  @IsUUID()
  order_id?: string;

  @IsOptional()
  @Transform(
    ({ value }: { value: unknown }) => value === 'true' || value === true,
  )
  @IsBoolean()
  unanswered?: boolean;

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

export class AnalyticsQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsISO8601()
  from?: string;

  @IsOptional()
  @IsISO8601()
  to?: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  channel?: string;

  @IsOptional()
  @IsIn(['day', 'week', 'month'])
  bucket?: 'day' | 'week' | 'month';

  /* items report order: worst average first (default), best first, or most rated first */
  @IsOptional()
  @IsIn(['worst', 'best', 'count'])
  sort?: 'worst' | 'best' | 'count';

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  min_count?: number;
}

export class ReplyDto {
  @IsString()
  @MinLength(2)
  @MaxLength(1000)
  text!: string;
}

export class ModerateDto {
  @IsIn(['publish', 'hide', 'flag', 'remove'])
  action!: 'publish' | 'hide' | 'flag' | 'remove';

  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;
}

export class UpdateRatingSettingsDto {
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(90)
  token_valid_days?: number;

  @IsOptional()
  @IsBoolean()
  auto_link_enabled?: boolean;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(4)
  low_threshold?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(4)
  item_low_threshold?: number;

  @IsOptional()
  @IsBoolean()
  alert_enabled?: boolean;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(50)
  fraud_max_attempts?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1440)
  fraud_window_minutes?: number;

  @IsOptional()
  @IsBoolean()
  dispatch_enabled?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1440)
  dispatch_delay_minutes?: number;
}

export class PlatformItemRatingDto {
  @IsOptional()
  @IsUUID()
  item_id?: string;

  @IsString()
  @MaxLength(150)
  item_name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  external_item_ref?: string;

  @IsInt()
  @Min(1)
  @Max(5)
  rating!: number;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  comment?: string;
}

/* a rating that came from a delivery platform (N5 calls the service; this is the manual / bridge route) */
export class PlatformRatingDto {
  @IsString()
  @Matches(/^[a-z][a-z0-9_]{1,29}$/)
  source_channel!: string;

  /* the platform's id of the rating: makes the ingestion idempotent */
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  external_ref!: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  external_order_ref?: string;

  @IsUUID()
  branch_id!: string;

  /* the POS order, when the platform order was imported as one */
  @IsOptional()
  @IsUUID()
  order_id?: string;

  @IsInt()
  @Min(1)
  @Max(5)
  overall!: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(5)
  food?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(5)
  service?: number;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  comment?: string;

  @IsOptional()
  @IsString()
  @MaxLength(150)
  customer_name?: string;

  @IsOptional()
  @IsISO8601()
  rated_at?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => PlatformItemRatingDto)
  items?: PlatformItemRatingDto[];
}
