import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEmail,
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
  MinLength,
  ValidateNested,
} from 'class-validator';

import { LOCALES } from '../../marketing/marketing.constants';
import type { MessageLocale } from '../../marketing/marketing.constants';
import { GEO_PURPOSES, OFFER_CHANNELS, PAID_CHANNELS } from '../geo.constants';
import type { GeoPurpose, OfferChannel, PaidChannel } from '../geo.constants';

const trim = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

const HHMM = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;
const HEX_COLOR = /^#[0-9A-Fa-f]{6}$/;

/* ----------------------------- public: consent ----------------------------- */

export class ConsentChoiceDto {
  @IsIn(GEO_PURPOSES)
  purpose!: GeoPurpose;

  /* the text version the person was shown (409 GEO_CONSENT_TEXT_CHANGED when stale) */
  @IsInt()
  @Min(1)
  version!: number;
}

export class PhoneRequestDto {
  @Transform(trim)
  @IsString()
  @MinLength(7)
  @MaxLength(30)
  phone!: string;

  @IsOptional()
  @IsIn(['sms', 'whatsapp'])
  channel?: 'sms' | 'whatsapp';

  @IsOptional()
  @IsIn(LOCALES)
  locale?: MessageLocale;
}

export class PhoneVerifyDto {
  @Transform(trim)
  @IsString()
  @MinLength(7)
  @MaxLength(30)
  phone!: string;

  @Transform(trim)
  @IsString()
  @Matches(/^\d{6}$/)
  code!: string;
}

export class SubscribeDto {
  /* required on /public/geo/subscribe; the QR route takes the branch from the table */
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(30)
  branch_code?: string;

  @IsArray()
  @ArrayMaxSize(7)
  @ValidateNested({ each: true })
  @Type(() => ConsentChoiceDto)
  consents!: ConsentChoiceDto[];

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(100)
  name?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(30)
  phone?: string;

  /* returned by POST /public/geo/phone/verify */
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  phone_proof?: string;

  @IsOptional()
  @Transform(trim)
  @IsEmail()
  @MaxLength(200)
  email?: string;

  @IsOptional()
  @IsIn(LOCALES)
  locale?: MessageLocale;
}

export class UpdateConsentsDto {
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(7)
  @ValidateNested({ each: true })
  @Type(() => ConsentChoiceDto)
  grant?: ConsentChoiceDto[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(7)
  @IsIn(GEO_PURPOSES, { each: true })
  withdraw?: GeoPurpose[];
}

export class OptoutDto {
  /* default: everything */
  @IsOptional()
  @IsIn(['all', 'channels'])
  scope?: 'all' | 'channels';

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(4)
  @IsIn(['sms', 'whatsapp', 'email', 'push'], { each: true })
  channels?: ('sms' | 'whatsapp' | 'email' | 'push')[];
}

export class PingDto {
  @IsNumber()
  @Min(-90)
  @Max(90)
  latitude!: number;

  @IsNumber()
  @Min(-180)
  @Max(180)
  longitude!: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100000)
  accuracy_m?: number;

  /* true when the PWA / app will show the offer itself, so no paid message is sent */
  @IsOptional()
  @IsBoolean()
  client_displays_offer?: boolean;
}

export class WalletLinksQueryDto {
  @IsOptional()
  @IsUUID()
  offer_id?: string;
}

/* ------------------------------ admin: settings ------------------------------ */

export class UpdateGeoSettingsDto {
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @IsOptional()
  @IsInt()
  @Min(50)
  @Max(5000)
  default_radius_m?: number;

  @IsOptional()
  @IsInt()
  @Min(10)
  @Max(2000)
  min_accuracy_m?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(43200)
  offer_cooldown_minutes?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(43200)
  subscriber_cooldown_minutes?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(20)
  daily_cap_per_subscriber?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100000)
  daily_cap_paid_messages?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(3600)
  min_ping_interval_seconds?: number;

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(2)
  @IsIn(PAID_CHANNELS, { each: true })
  paid_channel_order?: PaidChannel[];

  @IsOptional()
  @IsBoolean()
  require_phone_verification?: boolean;

  @IsOptional()
  @IsBoolean()
  respect_quiet_hours?: boolean;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(365)
  ping_retention_days?: number;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  @Matches(/^https?:\/\/[^\s]+$/)
  public_base_url?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  @Matches(/\{token\}/, { message: 'must contain {token}' })
  optout_url_template?: string;

  @IsOptional()
  @IsBoolean()
  wallet_mock_enabled?: boolean;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(100)
  pass_org_name?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(150)
  pass_description?: string;

  @IsOptional()
  @Matches(HEX_COLOR)
  pass_brand_color?: string;

  @IsOptional()
  @Matches(HEX_COLOR)
  pass_text_color?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(730)
  pass_validity_days?: number;
}

export class UpsertFenceDto {
  @IsOptional()
  @IsNumber()
  @Min(-90)
  @Max(90)
  latitude?: number;

  @IsOptional()
  @IsNumber()
  @Min(-180)
  @Max(180)
  longitude?: number;

  @IsOptional()
  @IsInt()
  @Min(50)
  @Max(5000)
  radius_m?: number;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(30)
  phone?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(300)
  address?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(300)
  website?: string;
}

export class PublishConsentTextDto {
  @IsIn(GEO_PURPOSES)
  purpose!: GeoPurpose;

  @Transform(trim)
  @IsString()
  @MinLength(20)
  @MaxLength(2000)
  text_ar!: string;

  @Transform(trim)
  @IsString()
  @MinLength(20)
  @MaxLength(2000)
  text_en!: string;
}

/* ------------------------------- admin: offers ------------------------------- */

export class CreateOfferDto {
  @Transform(trim)
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{2,40}$/)
  code!: string;

  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(150)
  name!: string;

  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  title_ar!: string;

  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  title_en!: string;

  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(300)
  body_ar!: string;

  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(300)
  body_en!: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(40)
  coupon_code?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  @Matches(/^https?:\/\/[^\s]+$/)
  link_url?: string;

  @IsOptional()
  @IsInt()
  @Min(50)
  @Max(5000)
  radius_m?: number;

  @IsOptional()
  @IsDateString()
  valid_from?: string;

  @IsOptional()
  @IsDateString()
  valid_to?: string;

  /* 0 = Sunday ... 6 = Saturday, in the restaurant time zone */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(7)
  @IsInt({ each: true })
  @Min(0, { each: true })
  @Max(6, { each: true })
  days_of_week?: number[];

  @IsOptional()
  @Matches(HHMM)
  time_from?: string;

  @IsOptional()
  @Matches(HHMM)
  time_to?: string;

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(4)
  @IsIn(OFFER_CHANNELS, { each: true })
  channels?: OfferChannel[];

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1000)
  priority?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(43200)
  cooldown_minutes?: number;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;
}

export class UpdateOfferDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(150)
  name?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  title_ar?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  title_en?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(300)
  body_ar?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(300)
  body_en?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(40)
  coupon_code?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  @Matches(/^https?:\/\/[^\s]+$/)
  link_url?: string;

  @IsOptional()
  @IsInt()
  @Min(50)
  @Max(5000)
  radius_m?: number;

  @IsOptional()
  @IsDateString()
  valid_from?: string;

  @IsOptional()
  @IsDateString()
  valid_to?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(7)
  @IsInt({ each: true })
  @Min(0, { each: true })
  @Max(6, { each: true })
  days_of_week?: number[];

  @IsOptional()
  @Matches(HHMM)
  time_from?: string;

  @IsOptional()
  @Matches(HHMM)
  time_to?: string;

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(4)
  @IsIn(OFFER_CHANNELS, { each: true })
  channels?: OfferChannel[];

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1000)
  priority?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(43200)
  cooldown_minutes?: number;

  /* send true to clear an optional field: names of fields to set back to NULL */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @IsIn(
    [
      'branch_id',
      'coupon_code',
      'link_url',
      'radius_m',
      'valid_from',
      'valid_to',
      'days_of_week',
      'time_window',
      'cooldown_minutes',
    ],
    { each: true },
  )
  clear?: string[];
}

export class ActivateOfferDto {
  @IsBoolean()
  active!: boolean;
}

/* ------------------------------ admin: wallet ------------------------------ */

export class AppleWalletConfigDto {
  @IsOptional()
  @IsBoolean()
  is_enabled?: boolean;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(100)
  pass_type_id?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(20)
  team_id?: string;

  /* PEM texts; stored encrypted, never returned */
  @IsOptional()
  @IsString()
  @MaxLength(20000)
  certificate_pem?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20000)
  private_key_pem?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  key_passphrase?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20000)
  wwdr_pem?: string;
}

export class GoogleWalletConfigDto {
  @IsOptional()
  @IsBoolean()
  is_enabled?: boolean;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(40)
  issuer_id?: string;

  @IsOptional()
  @Transform(trim)
  @IsEmail()
  @MaxLength(200)
  service_account_email?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20000)
  private_key_pem?: string;

  /* web origins allowed to start the save flow */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @IsString({ each: true })
  @MaxLength(200, { each: true })
  origins?: string[];
}

export class PassPreviewQueryDto {
  @IsOptional()
  @IsUUID()
  offer_id?: string;

  @IsUUID()
  branch_id!: string;
}

/* ------------------------------ admin: tools ------------------------------ */

export class TestSendDto {
  @IsIn(PAID_CHANNELS)
  channel!: PaidChannel;

  @Transform(trim)
  @IsString()
  @MinLength(7)
  @MaxLength(30)
  to!: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(300)
  text?: string;
}

export class SimulatePingDto {
  @IsUUID()
  branch_id!: string;

  @IsNumber()
  @Min(0)
  @Max(100000)
  distance_m!: number;
}

export class ListSubscribersQueryDto {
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

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(60)
  q?: string;

  @IsOptional()
  @IsIn(GEO_PURPOSES)
  purpose?: GeoPurpose;
}

export class GeoReportQueryDto {
  @IsOptional()
  @IsDateString()
  from?: string;

  @IsOptional()
  @IsDateString()
  to?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsUUID()
  offer_id?: string;
}

export class ListPingsQueryDto extends GeoReportQueryDto {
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

  @IsOptional()
  @IsString()
  @MaxLength(24)
  result?: string;
}

export class WithdrawSubscriberDto {
  @Transform(trim)
  @IsString()
  @MinLength(10)
  @MaxLength(300)
  reason!: string;
}
