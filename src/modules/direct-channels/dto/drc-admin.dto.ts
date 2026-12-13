import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export class BranchQueryDto {
  @IsUUID()
  branch_id!: string;
}

export class UpdateDrcSettingsDto {
  @IsOptional() @IsBoolean() online_enabled?: boolean;
  @IsOptional() @IsBoolean() accept_delivery?: boolean;
  @IsOptional() @IsBoolean() accept_pickup?: boolean;
  @IsOptional() @IsBoolean() accept_dine_in?: boolean;
  @IsOptional() @IsBoolean() accept_scheduled?: boolean;

  @IsOptional() @IsInt() @Min(0) @Max(1440) min_prep_minutes?: number;
  @IsOptional() @IsInt() @Min(1) @Max(60) schedule_max_days?: number;

  @IsOptional() @IsBoolean() cod_enabled?: boolean;

  /* BR-DRC-06: the cash-on-delivery cap of the branch; send null to remove the cap */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0)
  @Max(99999999)
  cod_max_amount?: number | null;

  @IsOptional() @IsBoolean() online_payment_enabled?: boolean;
  @IsOptional() @IsBoolean() guest_checkout_enabled?: boolean;
  @IsOptional() @IsBoolean() require_allergen_ack?: boolean;

  /* { ar: "...", en: "..." } shown with the menu (BR-DRC-10) */
  @IsOptional() @IsObject() allergen_notice?: Record<string, string>;

  /* the POS terminal and the service employee the online orders are created with */
  @IsOptional() @IsUUID() pos_terminal_id?: string | null;
  @IsOptional() @IsUUID() pos_user_id?: string | null;
  @IsOptional() @IsBoolean() auto_send_to_kitchen?: boolean;

  /* D19: the branch address shown to customers */
  @IsOptional() @IsString() @MaxLength(300) address?: string | null;
}

export class SeoUpsertDto {
  @IsIn(['ar', 'en'])
  locale!: string;

  @IsOptional() @IsString() @MaxLength(70) title?: string | null;
  @IsOptional() @IsString() @MaxLength(170) description?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  @Matches(/^[\p{L}\p{N}-]+$/u, {
    message: 'slug may only hold letters, digits and "-"',
  })
  slug?: string | null;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  @MaxLength(60, { each: true })
  keywords?: string[];

  @IsOptional() @IsBoolean() noindex?: boolean;
}

export class OrdersQueryDto {
  @IsUUID()
  branch_id!: string;

  @IsOptional()
  @IsIn([
    'pending_payment',
    'placed',
    'cancelled',
    'rejected',
    'payment_failed',
  ])
  status?: string;

  /* only orders that are still not in the POS */
  @IsOptional()
  @IsIn(['true', 'false'])
  unlinked?: string;

  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(200) limit?: number;
}

export class CancelOrderDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  reason?: string;
}

export class ReservationSettingsDto {
  @IsOptional() @IsBoolean() enabled?: boolean;
  @IsOptional() @IsInt() @Min(5) @Max(240) slot_minutes?: number;
  @IsOptional() @IsInt() @Min(15) @Max(480) duration_minutes?: number;

  @IsOptional() @Matches(/^([01][0-9]|2[0-3]):[0-5][0-9]$/) open_time?: string;
  @IsOptional() @Matches(/^([01][0-9]|2[0-3]):[0-5][0-9]$/) close_time?: string;

  @IsOptional() @IsInt() @Min(1) @Max(200) max_party_size?: number;
  @IsOptional() @IsInt() @Min(1) @Max(365) advance_days?: number;
  @IsOptional() @IsInt() @Min(0) @Max(10080) min_notice_minutes?: number;
  @IsOptional() @IsInt() @Min(1) @Max(100) capacity_percent?: number;

  /* Z1_GLUE: a booking holds a specific table (best fit) instead of seats only */
  @IsOptional() @IsBoolean() table_binding?: boolean;
  @IsOptional() @IsInt() @Min(0) @Max(120) table_buffer_minutes?: number;
  @IsOptional() @IsInt() @Min(0) @Max(240) no_show_grace_minutes?: number;
}

export class ReservationsQueryDto {
  @IsUUID()
  branch_id!: string;

  @IsOptional()
  @Matches(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/)
  date?: string;

  /* C17: a range of days (max 62), in the branch time zone */
  @IsOptional()
  @Matches(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/)
  from?: string;

  @IsOptional()
  @Matches(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/)
  to?: string;

  @IsOptional()
  @IsIn(['booked', 'cancelled', 'seated', 'no_show', 'completed'])
  status?: string;
}

/* C18 */
export class SetReservationStatusDto {
  @IsIn(['booked', 'seated', 'no_show', 'completed'])
  status!: 'booked' | 'seated' | 'no_show' | 'completed';

  /* 5-120, or null to clear the "will be late" note */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(5)
  @Max(120)
  late_minutes?: number | null;
}
