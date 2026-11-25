import {
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import { DatabaseService } from '../../database/database.service';
import { CustomersService } from '../crm/customers/customers.service';
import type { ProviderConfigRow } from '../marketing/common/mkt-types';
import {
  canEncryptSecrets,
  decryptSecret,
  encryptSecret,
} from '../marketing/common/mkt-util';
import { APP as MKT_APP } from '../marketing/marketing.constants';
import { MessageProviderRegistry } from '../marketing/providers/provider-registry.service';

import type {
  MessagingTestDto,
  UpsertMessagingDto,
} from './dto/geo-wallet.dto';
import { GeoDeliveryService } from './geo-delivery.service';
import { GeoRateLimiter } from './geo-rate-limiter.service';
import { GeoSettingsService } from './geo-settings.service';
import { maskPhone, parseObject, str } from './geo-util';
import { fieldError, invalidFields, maskMiddle } from './geo-validation';
import type { FieldError } from './geo-validation';
import { APP } from './geo.constants';
import type { PaidChannel } from './geo.constants';
import type { SendOutcome } from './geo.types';

const MINUTE = 60_000;

interface CredentialSpec {
  key: string;
  required: boolean;
  /* never shown, not even partly */
  secret: boolean;
  pattern: RegExp | null;
  hint_en: string;
  hint_ar: string;
}

interface ConfigSpec {
  key: string;
  required: boolean;
  pattern: RegExp | null;
  hint_en: string;
  hint_ar: string;
}

interface ProviderSpec {
  provider_code: string;
  channel: PaidChannel;
  label_en: string;
  label_ar: string;
  credentials: CredentialSpec[];
  config: ConfigSpec[];
  /* Twilio: a From number is needed unless a messaging service sid is given */
  sender: 'twilio' | 'none';
  webhooks: { label: string; path: string }[];
}

const TWILIO_CREDS: CredentialSpec[] = [
  {
    key: 'account_sid',
    required: true,
    secret: false,
    pattern: /^AC[0-9a-fA-F]{32}$/,
    hint_en: 'Account SID: AC followed by 32 hex characters.',
    hint_ar: 'Account SID: يبدأ بـ AC ثم 32 خانة.',
  },
  {
    key: 'auth_token',
    required: true,
    secret: true,
    pattern: /^[0-9a-fA-F]{32}$/,
    hint_en: 'Auth Token: 32 hex characters.',
    hint_ar: 'Auth Token: 32 خانة.',
  },
  {
    key: 'messaging_service_sid',
    required: false,
    secret: false,
    pattern: /^MG[0-9a-fA-F]{32}$/,
    hint_en:
      'Messaging Service SID (optional): MG followed by 32 hex characters.',
    hint_ar: 'Messaging Service SID (اختياري): يبدأ بـ MG.',
  },
];

const STATUS_CALLBACK: ConfigSpec = {
  key: 'status_callback_url',
  required: false,
  pattern: /^https:\/\/[^\s]+$/,
  hint_en: 'https URL of the status webhook (optional).',
  hint_ar: 'رابط https لاستقبال حالة التسليم (اختياري).',
};

export const MESSAGING_SPECS: ProviderSpec[] = [
  {
    provider_code: 'twilio_sms',
    channel: 'sms',
    label_en: 'Twilio SMS',
    label_ar: 'Twilio رسائل SMS',
    credentials: TWILIO_CREDS,
    config: [STATUS_CALLBACK],
    sender: 'twilio',
    webhooks: [
      { label: 'inbound', path: '/public/geo/webhooks/twilio/sms/inbound' },
      { label: 'status', path: '/public/geo/webhooks/twilio/sms/status' },
    ],
  },
  {
    provider_code: 'twilio_whatsapp',
    channel: 'whatsapp',
    label_en: 'Twilio WhatsApp',
    label_ar: 'Twilio واتساب',
    credentials: TWILIO_CREDS,
    config: [
      {
        key: 'content_sid',
        required: false,
        pattern: /^HX[0-9a-fA-F]{32}$/,
        hint_en:
          'Approved Content Template SID: HX followed by 32 hex characters.',
        hint_ar: 'معرّف القالب المعتمد: يبدأ بـ HX.',
      },
      STATUS_CALLBACK,
    ],
    sender: 'twilio',
    webhooks: [
      {
        label: 'inbound',
        path: '/public/geo/webhooks/twilio/whatsapp/inbound',
      },
      { label: 'status', path: '/public/geo/webhooks/twilio/whatsapp/status' },
    ],
  },
  {
    provider_code: 'meta_whatsapp',
    channel: 'whatsapp',
    label_en: 'WhatsApp Cloud API (Meta)',
    label_ar: 'واتساب Cloud API من Meta',
    credentials: [
      {
        key: 'access_token',
        required: true,
        secret: true,
        pattern: /^[A-Za-z0-9_-]{20,500}$/,
        hint_en: 'Permanent access token of the system user.',
        hint_ar: 'رمز الوصول الدائم لمستخدم النظام.',
      },
      {
        key: 'app_secret',
        required: true,
        secret: true,
        pattern: /^[0-9a-fA-F]{32}$/,
        hint_en: 'App secret (32 hex characters) used to verify webhooks.',
        hint_ar: 'App Secret (32 خانة) للتحقق من الـ webhooks.',
      },
      {
        key: 'verify_token',
        required: true,
        secret: true,
        pattern: /^[A-Za-z0-9_-]{8,100}$/,
        hint_en:
          'Any long random string; paste the same in the Meta webhook screen.',
        hint_ar: 'نص عشوائي طويل؛ ضعه نفسه في شاشة webhook في Meta.',
      },
    ],
    config: [
      {
        key: 'phone_number_id',
        required: true,
        pattern: /^[0-9]{6,20}$/,
        hint_en: 'Phone number ID (digits) of the WhatsApp Business number.',
        hint_ar: 'Phone number ID (أرقام) لرقم واتساب للأعمال.',
      },
      {
        key: 'template_name',
        required: false,
        pattern: /^[a-z0-9_]{1,512}$/,
        hint_en:
          'Approved template with ONE body variable (needed for business-initiated messages).',
        hint_ar:
          'القالب المعتمد بمتغير واحد (مطلوب للرسائل التي يبدأها المطعم).',
      },
      {
        key: 'template_language',
        required: false,
        pattern: /^[a-z]{2}(_[A-Z]{2})?$/,
        hint_en: 'Template language code, e.g. ar or en_US.',
        hint_ar: 'رمز لغة القالب مثل ar أو en_US.',
      },
      {
        key: 'api_version',
        required: false,
        pattern: /^v[0-9]{1,2}\.[0-9]$/,
        hint_en: 'Graph API version, e.g. v21.0.',
        hint_ar: 'إصدار Graph API مثل v21.0.',
      },
    ],
    sender: 'none',
    webhooks: [
      {
        label: 'webhook (GET handshake + POST events)',
        path: '/public/geo/webhooks/meta-whatsapp',
      },
    ],
  },
];

export interface CredentialView {
  set: boolean;
  /* a masked hint for non-secret ids, null for real secrets */
  masked: string | null;
  required: boolean;
  hint_en: string;
  hint_ar: string;
}

export interface MessagingProviderView {
  provider_code: string;
  channel: PaidChannel;
  label_en: string;
  label_ar: string;
  exists: boolean;
  id: string | null;
  is_active: boolean;
  display_name: string | null;
  sender_id: string | null;
  config: Record<string, unknown>;
  config_fields: {
    key: string;
    required: boolean;
    hint_en: string;
    hint_ar: string;
  }[];
  credentials: Record<string, CredentialView>;
  /* not_configured | incomplete | ready | active */
  status: 'not_configured' | 'incomplete' | 'ready' | 'active';
  missing: string[];
  problems: FieldError[];
  webhook_urls: { label: string; url: string | null }[];
}

export interface ChannelView {
  channel: PaidChannel;
  active_provider_code: string | null;
  /* the active provider only records messages (development) */
  active_is_log: boolean;
  /* a real provider with credentials is active: customers receive messages */
  delivers_real_messages: boolean;
}

export interface MessagingOverview {
  public_base_url: string | null;
  secret_key_ok: boolean;
  channels: ChannelView[];
  providers: MessagingProviderView[];
}

export interface TestSendLog {
  id: string;
  channel: string;
  provider_code: string | null;
  to_masked: string;
  status: string;
  error_code: string | null;
  provider_message_id: string | null;
  requested_by: string | null;
  created_at: Date;
}

interface Evaluation {
  /* wrong format: always refused */
  problems: FieldError[];
  /* required but empty: only blocks activation */
  missing: string[];
}

function specOf(code: string): ProviderSpec {
  const spec = MESSAGING_SPECS.find((s) => s.provider_code === code);

  if (!spec) {
    throw new NotFoundException({
      code: 'GEO_PROVIDER_UNKNOWN',
      message: `Unknown provider. Use one of: ${MESSAGING_SPECS.map((s) => s.provider_code).join(', ')}.`,
    });
  }

  return spec;
}

function isMasked(value: string): boolean {
  return value.length === 0 || value.includes('...') || /^\*+$/.test(value);
}

/*
 * The SMS / WhatsApp settings screen. The providers themselves are rows of the
 * marketing module (mkt_provider_configs), shared with campaigns; this service
 * reads and writes those rows with validation per provider, masks every secret
 * and sends test messages. Nothing is sent to customers by it.
 */
@Injectable()
export class GeoMessagingService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly registry: MessageProviderRegistry,
    private readonly delivery: GeoDeliveryService,
    private readonly customers: CustomersService,
    private readonly settings: GeoSettingsService,
    private readonly limiter: GeoRateLimiter,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  private async rowOf(spec: ProviderSpec): Promise<ProviderConfigRow | null> {
    const row = await this.db()('mkt_provider_configs')
      .withSchema(MKT_APP)
      .where({ channel: spec.channel, provider_code: spec.provider_code })
      .select<ProviderConfigRow[]>('*')
      .first();

    return row ?? null;
  }

  private credsOf(row: ProviderConfigRow | null): Record<string, string> {
    if (!row || !row.credentials_enc) return {};

    try {
      const parsed = parseObject(decryptSecret(row.credentials_enc)) ?? {};
      const out: Record<string, string> = {};

      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === 'string') out[k] = v;
      }

      return out;
    } catch {
      return {};
    }
  }

  private evaluate(
    spec: ProviderSpec,
    creds: Record<string, string>,
    config: Record<string, unknown>,
    senderId: string | null,
  ): Evaluation {
    const problems: FieldError[] = [];
    const missing: string[] = [];

    for (const c of spec.credentials) {
      const value = creds[c.key];

      if (!value) {
        if (c.required) missing.push(`credentials.${c.key}`);
      } else if (c.pattern && !c.pattern.test(value)) {
        problems.push(
          fieldError(
            `credentials.${c.key}`,
            'GEO_MESSAGING_FORMAT',
            c.hint_en,
            c.hint_ar,
          ),
        );
      }
    }

    for (const c of spec.config) {
      const value = str(config[c.key]);

      if (!value) {
        if (c.required) missing.push(`config.${c.key}`);
      } else if (c.pattern && !c.pattern.test(value)) {
        problems.push(
          fieldError(
            `config.${c.key}`,
            'GEO_MESSAGING_FORMAT',
            c.hint_en,
            c.hint_ar,
          ),
        );
      }
    }

    if (spec.sender === 'twilio') {
      if (senderId && !/^\+[1-9][0-9]{6,14}$/.test(senderId)) {
        problems.push(
          fieldError(
            'sender_id',
            'GEO_MESSAGING_FORMAT',
            'sender_id must be a phone number in E.164 format, e.g. +96279XXXXXXX (no whatsapp: prefix).',
            'sender_id يجب أن يكون رقماً بصيغة E.164 مثل +96279XXXXXXX (بدون whatsapp:).',
          ),
        );
      }

      if (!senderId && !creds.messaging_service_sid)
        missing.push('sender_id (or credentials.messaging_service_sid)');
    }

    return { problems, missing };
  }

  private async baseUrl(): Promise<string | null> {
    const base = (await this.settings.get()).public_base_url;

    return base ? base.replace(/\/+$/, '') : null;
  }

  private view(
    spec: ProviderSpec,
    row: ProviderConfigRow | null,
    base: string | null,
  ): MessagingProviderView {
    const creds = this.credsOf(row);
    const config = row ? row.config : {};
    const evaluation = this.evaluate(
      spec,
      creds,
      config,
      row ? row.sender_id : null,
    );
    const credentials: Record<string, CredentialView> = {};

    for (const c of spec.credentials) {
      const value = creds[c.key];

      credentials[c.key] = {
        set: Boolean(value),
        masked: value
          ? c.secret
            ? '********'
            : maskMiddle(value, 4, 2)
          : null,
        required: c.required,
        hint_en: c.hint_en,
        hint_ar: c.hint_ar,
      };
    }

    const status: MessagingProviderView['status'] = !row
      ? 'not_configured'
      : evaluation.missing.length > 0 || evaluation.problems.length > 0
        ? 'incomplete'
        : row.is_active
          ? 'active'
          : 'ready';

    return {
      provider_code: spec.provider_code,
      channel: spec.channel,
      label_en: spec.label_en,
      label_ar: spec.label_ar,
      exists: row !== null,
      id: row ? row.id : null,
      is_active: row ? row.is_active : false,
      display_name: row ? row.display_name : null,
      sender_id: row ? row.sender_id : null,
      config,
      config_fields: spec.config.map((c) => ({
        key: c.key,
        required: c.required,
        hint_en: c.hint_en,
        hint_ar: c.hint_ar,
      })),
      credentials,
      status,
      missing: evaluation.missing,
      problems: evaluation.problems,
      webhook_urls: spec.webhooks.map((w) => ({
        label: w.label,
        url: base ? `${base}/api/v1${w.path}` : null,
      })),
    };
  }

  async overview(): Promise<MessagingOverview> {
    const base = await this.baseUrl();
    const providers: MessagingProviderView[] = [];

    for (const spec of MESSAGING_SPECS) {
      providers.push(this.view(spec, await this.rowOf(spec), base));
    }

    const channels: ChannelView[] = [];

    for (const channel of ['sms', 'whatsapp'] as const) {
      const active = await this.delivery.activeProvider(channel);
      const isLog = active?.provider_code === 'log';
      const ready = providers.find(
        (p) => p.channel === channel && p.is_active && p.status === 'active',
      );

      channels.push({
        channel,
        active_provider_code: active ? active.provider_code : null,
        active_is_log: isLog,
        delivers_real_messages: ready !== undefined,
      });
    }

    return {
      public_base_url: base,
      secret_key_ok: canEncryptSecrets(),
      channels,
      providers,
    };
  }

  async upsert(
    code: string,
    dto: UpsertMessagingDto,
    user: AuthenticatedUserContext,
  ): Promise<MessagingProviderView> {
    const spec = specOf(code);
    const row = await this.rowOf(spec);
    const errors: FieldError[] = [];
    const creds = this.credsOf(row);
    const config: Record<string, unknown> = { ...(row ? row.config : {}) };
    let credsTouched = false;

    if (dto.credentials) {
      const known = new Set(spec.credentials.map((c) => c.key));

      for (const [key, raw] of Object.entries(dto.credentials)) {
        if (!known.has(key)) {
          errors.push(
            fieldError(
              `credentials.${key}`,
              'GEO_MESSAGING_UNKNOWN_KEY',
              `Unknown credential "${key}" for ${spec.provider_code}.`,
              `مفتاح غير معروف "${key}" للمزوّد ${spec.provider_code}.`,
            ),
          );
          continue;
        }

        const value = typeof raw === 'string' ? raw.trim() : '';

        /* empty or masked = keep what is stored */
        if (isMasked(value)) continue;

        creds[key] = value;
        credsTouched = true;
      }
    }

    if (dto.config) {
      const known = new Set(spec.config.map((c) => c.key));

      for (const [key, raw] of Object.entries(dto.config)) {
        if (!known.has(key)) {
          errors.push(
            fieldError(
              `config.${key}`,
              'GEO_MESSAGING_UNKNOWN_KEY',
              `Unknown setting "${key}" for ${spec.provider_code}.`,
              `إعداد غير معروف "${key}" للمزوّد ${spec.provider_code}.`,
            ),
          );
          continue;
        }

        const value = typeof raw === 'string' ? raw.trim() : raw;

        if (value === '' || value === null) delete config[key];
        else config[key] = value;
      }
    }

    const senderId =
      dto.sender_id !== undefined
        ? dto.sender_id.trim() === ''
          ? null
          : dto.sender_id.trim()
        : row
          ? row.sender_id
          : null;
    const evaluation = this.evaluate(spec, creds, config, senderId);

    errors.push(...evaluation.problems);

    if (errors.length > 0) throw invalidFields('GEO_MESSAGING_INVALID', errors);

    if (credsTouched && !canEncryptSecrets()) {
      throw new UnprocessableEntityException({
        code: 'MKT_SECRET_KEY_MISSING',
        message:
          'MKT_SECRET_KEY (16+ characters) must be set before provider credentials can be stored.',
      });
    }

    /* an active provider must stay complete; a new one only when it is switched on */
    if (
      (dto.activate === true || (row !== null && row.is_active)) &&
      evaluation.missing.length > 0
    ) {
      throw new UnprocessableEntityException({
        code: 'GEO_MESSAGING_INCOMPLETE',
        message: `Missing: ${evaluation.missing.join(', ')}.`,
        missing: evaluation.missing,
      });
    }

    if (dto.activate === true && !this.registry.get(spec.provider_code)) {
      throw new UnprocessableEntityException({
        code: 'MKT_PROVIDER_NOT_IMPLEMENTED',
        message: 'No implementation is registered for this provider code.',
      });
    }

    const enc =
      credsTouched || !row
        ? Object.keys(creds).length > 0
          ? encryptSecret(JSON.stringify(creds))
          : null
        : row.credentials_enc;

    await this.db().transaction(async (trx) => {
      if (row) {
        await trx('mkt_provider_configs')
          .withSchema(MKT_APP)
          .where({ id: row.id })
          .update({
            display_name: dto.display_name ?? row.display_name,
            sender_id: senderId,
            credentials_enc: enc,
            config: JSON.stringify(config),
            updated_at: trx.fn.now(),
            updated_by: user.claims.sub,
          });
      } else {
        await trx('mkt_provider_configs')
          .withSchema(MKT_APP)
          .insert({
            channel: spec.channel,
            provider_code: spec.provider_code,
            display_name: dto.display_name ?? spec.label_en,
            sender_id: senderId,
            credentials_enc: enc,
            config: JSON.stringify(config),
            updated_by: user.claims.sub,
          });
      }

      if (dto.activate === true) {
        await trx('mkt_provider_configs')
          .withSchema(MKT_APP)
          .where({ channel: spec.channel, is_active: true })
          .update({ is_active: false, updated_at: trx.fn.now() });
        await trx('mkt_provider_configs')
          .withSchema(MKT_APP)
          .where({ channel: spec.channel, provider_code: spec.provider_code })
          .update({
            is_active: true,
            updated_at: trx.fn.now(),
            updated_by: user.claims.sub,
          });
      }
    });

    return this.view(spec, await this.rowOf(spec), await this.baseUrl());
  }

  /* switch a channel back to the recording "log" provider (stops real sending) */
  async deactivate(
    code: string,
    user: AuthenticatedUserContext,
  ): Promise<MessagingProviderView> {
    const spec = specOf(code);
    const row = await this.rowOf(spec);

    if (!row) {
      throw new NotFoundException({
        code: 'GEO_PROVIDER_NOT_CONFIGURED',
        message: 'This provider has no saved settings.',
      });
    }

    await this.db().transaction(async (trx) => {
      await trx('mkt_provider_configs')
        .withSchema(MKT_APP)
        .where({ id: row.id })
        .update({
          is_active: false,
          updated_at: trx.fn.now(),
          updated_by: user.claims.sub,
        });
      await trx('mkt_provider_configs')
        .withSchema(MKT_APP)
        .where({ channel: spec.channel, provider_code: 'log' })
        .update({
          is_active: true,
          updated_at: trx.fn.now(),
          updated_by: user.claims.sub,
        });
    });

    return this.view(spec, await this.rowOf(spec), await this.baseUrl());
  }

  /* ------------------------------ test sending ------------------------------ */

  async logTest(
    channel: PaidChannel,
    providerCode: string | null,
    destination: string,
    outcome: SendOutcome,
    userId: string,
  ): Promise<void> {
    await this.db()('mkt_geo_test_sends')
      .withSchema(APP)
      .insert({
        channel,
        provider_code: providerCode,
        to_masked: maskPhone(destination) ?? '***',
        status: outcome.status,
        error_code: outcome.error_code,
        provider_message_id: outcome.provider_message_id,
        requested_by: userId,
      });
  }

  /*
   * One message to a number the admin types, through the chosen provider
   * (active or not). The result is returned and logged (number masked). The
   * admin is trusted to type their own number: no consent is needed.
   */
  async test(
    code: string,
    dto: MessagingTestDto,
    user: AuthenticatedUserContext,
  ) {
    const spec = specOf(code);
    const row = await this.rowOf(spec);

    if (!row) {
      throw new NotFoundException({
        code: 'GEO_PROVIDER_NOT_CONFIGURED',
        message: 'Save the provider settings first.',
      });
    }

    const evaluation = this.evaluate(
      spec,
      this.credsOf(row),
      row.config,
      row.sender_id,
    );

    if (evaluation.missing.length > 0 || evaluation.problems.length > 0) {
      throw new UnprocessableEntityException({
        code: 'GEO_MESSAGING_INCOMPLETE',
        message: `The settings are incomplete: ${[...evaluation.missing, ...evaluation.problems.map((p) => p.field)].join(', ')}.`,
        missing: evaluation.missing,
      });
    }

    this.limiter.check(`msg-test:${user.claims.sub}`, 5, MINUTE);

    const phone = await this.customers.parsePhone(dto.to);
    const name = await this.settings.restaurantName();
    const text =
      dto.text ??
      `Test message from ${name}. If you received this, ${spec.label_en} works.`;
    const outcome = await this.delivery.sendWithConfig(
      row,
      spec.channel,
      phone,
      text,
      null,
    );

    await this.logTest(
      spec.channel,
      spec.provider_code,
      phone,
      outcome,
      user.claims.sub,
    );

    return {
      ok: outcome.ok,
      outcome,
      provider_is_active: row.is_active,
      note: row.is_active
        ? null
        : 'The message went through a provider that is NOT active yet. Activate it with PUT ... { "activate": true } to use it for customers.',
    };
  }

  async tests(limit = 20): Promise<{ items: TestSendLog[] }> {
    const items = await this.db()('mkt_geo_test_sends')
      .withSchema(APP)
      .select<TestSendLog[]>('*')
      .orderBy('created_at', 'desc')
      .limit(limit);

    return { items };
  }
}
