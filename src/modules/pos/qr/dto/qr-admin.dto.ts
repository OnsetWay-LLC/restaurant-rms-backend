import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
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
} from 'class-validator';
import { Type } from 'class-transformer';

import {
  KIOSK_CARD_PROVIDERS,
  KIOSK_PAYMENT_METHODS,
  ORDER_MODES,
} from '../qr.constants';

export class BranchQueryDto {
  @IsUUID()
  branch_id!: string;
}

export class GenerateAllTokensDto {
  @IsUUID()
  branch_id!: string;
}

export class UpdateQrSettingsDto {
  @IsOptional()
  @IsBoolean()
  qr_enabled?: boolean;

  /* F8: the permanent official option - guests are served from the hall screen only */
  @IsOptional()
  @IsBoolean()
  hall_screen_only?: boolean;

  @IsOptional()
  @IsIn(ORDER_MODES)
  order_mode?: (typeof ORDER_MODES)[number];

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(120)
  escalation_minutes?: number;

  @IsOptional()
  @IsBoolean()
  allow_phone_entry?: boolean;

  /* the employee the direct mode sends orders as (needs pos.order.update + pos.order.view_all) */
  @IsOptional()
  @IsUUID()
  direct_user_id?: string;

  /* F16: the branch checked its Wi-Fi / data coverage at the tables */
  @IsOptional()
  @IsBoolean()
  connectivity_checked?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  connectivity_note?: string;

  /* F11: dates of the pager retirement */
  @IsOptional()
  @IsDateString()
  pager_notice_date?: string;

  @IsOptional()
  @IsDateString()
  pager_decommission_date?: string;

  /* Q1 kiosk: the ways the customer may pay on the kiosk screen */
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayUnique()
  @IsIn(KIOSK_PAYMENT_METHODS, { each: true })
  kiosk_payments?: (typeof KIOSK_PAYMENT_METHODS)[number][];

  /* Q1 kiosk: back to the welcome screen after this many idle seconds (30-600) */
  @IsOptional()
  @IsInt()
  @Min(30)
  @Max(600)
  kiosk_idle_seconds?: number;

  /* Q1 kiosk: the POS terminal (with an open shift + cash session) the kiosk orders are created on; null = use the online-orders terminal */
  @IsOptional()
  @IsUUID()
  kiosk_pos_terminal_id?: string | null;

  /* Q1 kiosk: the service employee the kiosk orders are created as; null = use the online-orders employee, then direct_user_id */
  @IsOptional()
  @IsUUID()
  kiosk_user_id?: string | null;

  /* Q1 kiosk: card terminal provider: disabled (default), mock (tests, never in production) or connector (N1 generic HTTP connector) */
  @IsOptional()
  @IsIn(KIOSK_CARD_PROVIDERS)
  kiosk_card_provider?: (typeof KIOSK_CARD_PROVIDERS)[number];

  @IsOptional()
  @Matches(/^[a-z0-9_-]{2,60}$/)
  kiosk_card_connector_code?: string | null;
}

export class SetSectionWaitersDto {
  @IsArray()
  @ArrayMaxSize(50)
  @IsUUID('all', { each: true })
  user_ids!: string[];
}

export class NotificationsQueryDto {
  @IsUUID()
  branch_id!: string;

  @IsOptional()
  @IsIn(['true', 'false'])
  unread?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;
}
