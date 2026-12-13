import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsIn,
  IsInt,
  IsObject,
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

import { SegmentRulesDto } from '../../crm/dto/crm-extra.dto';
import {
  AUDIENCE_TYPES,
  CHANNELS,
  CONSENT_SOURCES,
  LOCALES,
  MESSAGE_CLASSES,
  SUPPRESSION_REASONS,
  TRIGGER_TYPES,
} from '../marketing.constants';
import type {
  AudienceType,
  MessageChannel,
  MessageClass,
  MessageLocale,
  TriggerType,
} from '../marketing.constants';

const trim = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

const MONEY = /^\d{1,14}(\.\d{1,4})?$/;
const HHMM = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;

export class PageQueryDto {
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

/* ------------------------------- settings ------------------------------- */

export class ChannelCostsDto {
  @IsOptional()
  @Matches(MONEY)
  sms?: string;

  @IsOptional()
  @Matches(MONEY)
  whatsapp?: string;

  @IsOptional()
  @Matches(MONEY)
  email?: string;

  @IsOptional()
  @Matches(MONEY)
  push?: string;
}

export class UpdateMktSettingsDto {
  @IsOptional()
  @Matches(HHMM)
  window_start?: string;

  @IsOptional()
  @Matches(HHMM)
  window_end?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(366)
  @IsDateString({ strict: true }, { each: true })
  blocked_dates?: string[];

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100)
  freq_cap_count?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(8760)
  freq_cap_hours?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(6000)
  default_throttle_per_minute?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(90)
  attribution_window_days?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(240)
  consent_validity_months?: number;

  @IsOptional()
  @ValidateNested()
  @Type(() => ChannelCostsDto)
  channel_costs?: ChannelCostsDto;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  @Matches(/\{token\}/, { message: 'must contain {token}' })
  unsubscribe_url_template?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  @Matches(/\{token\}/, { message: 'must contain {token}' })
  click_url_template?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(3650)
  token_ttl_days?: number;
}

/* ------------------------------ providers ------------------------------ */

export class CreateProviderConfigDto {
  @IsIn(CHANNELS)
  channel!: MessageChannel;

  @Matches(/^[a-z0-9_-]{2,40}$/)
  provider_code!: string;

  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  display_name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  sender_id?: string;

  /* API key / secret blob; stored encrypted, never returned */
  @IsOptional()
  @IsString()
  @MaxLength(4000)
  credentials?: string;

  /* shared secret the provider sends with webhooks; only a hash is kept */
  @IsOptional()
  @IsString()
  @MinLength(16)
  @MaxLength(200)
  webhook_secret?: string;

  @IsOptional()
  @IsObject()
  config?: Record<string, unknown>;

  /* prepaid credit in the restaurant currency; omit for unlimited */
  @IsOptional()
  @Matches(MONEY)
  credit_balance?: string;
}

export class UpdateProviderConfigDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  display_name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  sender_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(4000)
  credentials?: string;

  @IsOptional()
  @IsString()
  @MinLength(16)
  @MaxLength(200)
  webhook_secret?: string;

  @IsOptional()
  @IsObject()
  config?: Record<string, unknown>;

  @IsOptional()
  @Matches(MONEY)
  credit_balance?: string;
}

export class TopupCreditDto {
  @Matches(MONEY)
  amount!: string;
}

/* ------------------------------ templates ------------------------------ */

export class CreateTemplateDto {
  @Matches(/^[a-z0-9_.-]{2,60}$/)
  code!: string;

  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(150)
  name!: string;

  @IsIn(CHANNELS)
  channel!: MessageChannel;

  @IsOptional()
  @IsIn(MESSAGE_CLASSES)
  message_class?: MessageClass;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  subject_ar?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  subject_en?: string;

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(4000)
  body_ar?: string;

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(4000)
  body_en?: string;
}

export class UpdateTemplateDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(150)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  subject_ar?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  subject_en?: string;

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(4000)
  body_ar?: string;

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(4000)
  body_en?: string;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;
}

export class ListTemplatesQueryDto extends PageQueryDto {
  @IsOptional()
  @IsIn(CHANNELS)
  channel?: MessageChannel;

  @IsOptional()
  @IsIn(['true', 'false'])
  is_active?: string;
}

/* B23: POST /marketing/campaigns/:id/actions/send-test */
export class SendTestDto {
  /* e-mail address, or phone in E.164 (+9627...) */
  @IsString()
  @MinLength(5)
  @MaxLength(150)
  to!: string;

  @IsOptional()
  @IsIn(LOCALES)
  locale?: MessageLocale;
}

export class TemplatePreviewDto {
  @IsOptional()
  @IsIn(LOCALES)
  locale?: MessageLocale;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  customer_name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  coupon_code?: string;
}

/* ------------------------------- consents ------------------------------- */

export class RecordConsentDto {
  @IsUUID()
  customer_id!: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(4)
  @IsIn(CHANNELS, { each: true })
  channels!: MessageChannel[];

  @IsOptional()
  @IsIn(['granted', 'withdrawn'])
  status?: 'granted' | 'withdrawn';

  @IsIn(CONSENT_SOURCES)
  source!: (typeof CONSENT_SOURCES)[number];

  /* the exact wording shown to the customer */
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  consent_text?: string;

  @IsOptional()
  @IsString()
  @MaxLength(45)
  ip_address?: string;

  @IsOptional()
  @IsDateString()
  expires_at?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  reason?: string;
}

export class WithdrawConsentQueryDto {
  @IsOptional()
  @IsIn(CONSENT_SOURCES)
  source?: (typeof CONSENT_SOURCES)[number];

  @IsOptional()
  @IsString()
  @MaxLength(200)
  reason?: string;
}

export class UnsubscribeDto {
  /* omit to withdraw every channel */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(4)
  @IsIn(CHANNELS, { each: true })
  channels?: MessageChannel[];
}

/* ----------------------------- suppressions ----------------------------- */

export class CreateSuppressionDto {
  @IsIn(['phone', 'email', 'customer'])
  identifier_type!: 'phone' | 'email' | 'customer';

  @Transform(trim)
  @IsString()
  @MinLength(3)
  @MaxLength(200)
  identifier_value!: string;

  @IsOptional()
  @IsIn(['all', ...CHANNELS])
  channel?: 'all' | MessageChannel;

  @IsOptional()
  @IsIn(SUPPRESSION_REASONS)
  reason?: (typeof SUPPRESSION_REASONS)[number];

  @IsOptional()
  @IsString()
  @MaxLength(300)
  note?: string;

  @IsOptional()
  @IsDateString()
  expires_at?: string;
}

export class ImportSuppressionsDto {
  /*
   * CSV text: identifier_type,identifier_value,channel,reason,note
   * (header line optional). source is mandatory so the import is traceable.
   */
  @IsString()
  @MinLength(3)
  @MaxLength(5_000_000)
  csv!: string;

  @IsString()
  @MinLength(3)
  @MaxLength(30)
  source!: string;
}

export class LiftSuppressionDto {
  @Transform(trim)
  @IsString()
  @MinLength(10)
  @MaxLength(300)
  reason!: string;
}

export class ListSuppressionsQueryDto extends PageQueryDto {
  @IsOptional()
  @IsIn(['all', ...CHANNELS])
  channel?: 'all' | MessageChannel;

  @IsOptional()
  @IsIn(SUPPRESSION_REASONS)
  reason?: (typeof SUPPRESSION_REASONS)[number];

  @IsOptional()
  @IsIn(['active', 'lifted', 'expired'])
  state?: 'active' | 'lifted' | 'expired';

  @IsOptional()
  @IsString()
  @MaxLength(100)
  q?: string;
}

/* ------------------------------- campaigns ------------------------------- */

export class AudienceConfigDto {
  /* audience_type = segment: a CRM manual segment */
  @IsOptional()
  @IsUUID()
  segment_id?: string;

  /* audience_type = filter: ad-hoc rules, same fields as a CRM segment */
  @IsOptional()
  @ValidateNested()
  @Type(() => SegmentRulesDto)
  rules?: SegmentRulesDto;

  /* audience_type = occasion */
  @IsOptional()
  @IsIn(['birthday', 'anniversary', 'other'])
  occasion_type?: 'birthday' | 'anniversary' | 'other';

  /* occasion / loyalty_expiry: look-ahead in days */
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(366)
  days?: number;
}

export class CreateCampaignDto {
  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(150)
  name!: string;

  @IsIn(CHANNELS)
  channel!: MessageChannel;

  @IsOptional()
  @IsIn(CHANNELS)
  fallback_channel?: MessageChannel;

  @IsIn(AUDIENCE_TYPES)
  audience_type!: AudienceType;

  @IsOptional()
  @ValidateNested()
  @Type(() => AudienceConfigDto)
  audience_config?: AudienceConfigDto;

  @IsUUID()
  template_id!: string;

  @IsOptional()
  @IsIn(LOCALES)
  locale?: MessageLocale;

  @IsOptional()
  @IsDateString()
  scheduled_at?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(6000)
  throttle_per_minute?: number;

  @IsOptional()
  @IsIn(['defer', 'reject'])
  send_window_policy?: 'defer' | 'reject';

  @IsOptional()
  @IsString()
  @MaxLength(40)
  coupon_code?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  @Matches(/^https?:\/\//)
  link_url?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(50)
  control_group_pct?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(90)
  attribution_window_days?: number;

  @IsOptional()
  @Matches(MONEY)
  budget_limit?: string;
}

export class UpdateCampaignDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(150)
  name?: string;

  @IsOptional()
  @IsIn(CHANNELS)
  fallback_channel?: MessageChannel;

  @IsOptional()
  @ValidateNested()
  @Type(() => AudienceConfigDto)
  audience_config?: AudienceConfigDto;

  @IsOptional()
  @IsUUID()
  template_id?: string;

  @IsOptional()
  @IsIn(LOCALES)
  locale?: MessageLocale;

  @IsOptional()
  @IsDateString()
  scheduled_at?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(6000)
  throttle_per_minute?: number;

  @IsOptional()
  @IsIn(['defer', 'reject'])
  send_window_policy?: 'defer' | 'reject';

  @IsOptional()
  @IsString()
  @MaxLength(40)
  coupon_code?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  @Matches(/^https?:\/\//)
  link_url?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(50)
  control_group_pct?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(90)
  attribution_window_days?: number;

  @IsOptional()
  @Matches(MONEY)
  budget_limit?: string;
}

export class ScheduleCampaignDto {
  @IsDateString()
  scheduled_at!: string;

  @IsOptional()
  @IsIn(['defer', 'reject'])
  send_window_policy?: 'defer' | 'reject';
}

export class CancelCampaignDto {
  @Transform(trim)
  @IsString()
  @MinLength(3)
  @MaxLength(300)
  reason!: string;
}

export class ListCampaignsQueryDto extends PageQueryDto {
  @IsOptional()
  @IsIn([
    'draft',
    'scheduled',
    'running',
    'paused',
    'completed',
    'cancelled',
    'failed',
  ])
  status?: string;

  @IsOptional()
  @IsIn(CHANNELS)
  channel?: MessageChannel;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  q?: string;
}

export class ListMessagesQueryDto extends PageQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(30)
  status?: string;

  @IsOptional()
  @IsUUID()
  customer_id?: string;
}

/* ------------------------------ automations ------------------------------ */

export class TriggerConfigDto {
  /* birthday / anniversary: send N days before the occasion (0 = on the day) */
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(60)
  days_before?: number;

  /* lapsed: no visit for N days */
  @IsOptional()
  @IsInt()
  @Min(7)
  @Max(730)
  inactive_days?: number;
}

export class CreateAutomationDto {
  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(150)
  name!: string;

  @IsIn(TRIGGER_TYPES)
  trigger_type!: TriggerType;

  @IsOptional()
  @ValidateNested()
  @Type(() => TriggerConfigDto)
  trigger_config?: TriggerConfigDto;

  @IsIn(CHANNELS)
  channel!: MessageChannel;

  @IsOptional()
  @IsIn(CHANNELS)
  fallback_channel?: MessageChannel;

  @IsUUID()
  template_id!: string;

  @IsOptional()
  @IsIn(LOCALES)
  locale?: MessageLocale;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(43200)
  delay_minutes?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(730)
  cooldown_days?: number;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  coupon_code?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  @Matches(/^https?:\/\//)
  link_url?: string;
}

export class UpdateAutomationDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(150)
  name?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => TriggerConfigDto)
  trigger_config?: TriggerConfigDto;

  @IsOptional()
  @IsIn(CHANNELS)
  fallback_channel?: MessageChannel;

  @IsOptional()
  @IsUUID()
  template_id?: string;

  @IsOptional()
  @IsIn(LOCALES)
  locale?: MessageLocale;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(43200)
  delay_minutes?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(730)
  cooldown_days?: number;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  coupon_code?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  @Matches(/^https?:\/\//)
  link_url?: string;
}

export class ActivateAutomationDto {
  @IsBoolean()
  active!: boolean;
}

export class ListEnrollmentsQueryDto extends PageQueryDto {
  @IsOptional()
  @IsIn(['scheduled', 'sent', 'cancelled', 'skipped'])
  state?: string;
}

/* -------------------------------- budgets -------------------------------- */

export class CreateBudgetDto {
  @IsOptional()
  @IsIn(['all', ...CHANNELS])
  channel?: 'all' | MessageChannel;

  /* YYYY-MM */
  @Matches(/^\d{4}-(0[1-9]|1[0-2])$/)
  period_month!: string;

  @Matches(MONEY)
  limit_amount!: string;
}

export class UpdateBudgetDto {
  @Matches(MONEY)
  limit_amount!: string;
}

export class ListBudgetsQueryDto {
  @IsOptional()
  @Matches(/^\d{4}-(0[1-9]|1[0-2])$/)
  period?: string;
}

/* -------------------------------- reports -------------------------------- */

export class RoiReportQueryDto {
  @IsOptional()
  @IsDateString()
  from?: string;

  @IsOptional()
  @IsDateString()
  to?: string;

  @IsOptional()
  @IsIn(CHANNELS)
  channel?: MessageChannel;
}

export class RecomputeAttributionDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(90)
  attribution_window_days?: number;
}

export class SpendReportQueryDto {
  @IsOptional()
  @IsDateString()
  from?: string;

  @IsOptional()
  @IsDateString()
  to?: string;
}
