import { randomUUID } from 'crypto';

import { Injectable, Logger } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';
import type { ProviderConfigRow } from '../marketing/common/mkt-types';
import { decryptSecret, smsSegments } from '../marketing/common/mkt-util';
import { APP as MKT_APP } from '../marketing/marketing.constants';
import { MessageProviderRegistry } from '../marketing/providers/provider-registry.service';

import { GeoSettingsService } from './geo-settings.service';
import { fillUrl, signTicket, ticketExp } from './geo-util';
import type { PaidChannel } from './geo.constants';
import type { OfferRow, SendOutcome } from './geo.types';

export interface ProviderStatus {
  channel: PaidChannel;
  provider_code: string | null;
  display_name: string | null;
  is_log_provider: boolean;
  implemented: boolean;
  has_credentials: boolean;
  ready: boolean;
}

const YEAR_SECONDS = 365 * 24 * 3600;

function failedOutcome(
  code: string,
  extra: Partial<SendOutcome> = {},
  providerCode: string | null = null,
): SendOutcome {
  return {
    ok: false,
    status: 'failed',
    provider_code: providerCode,
    provider_message_id: null,
    error_code: code,
    retryable: false,
    auth_error: false,
    ...extra,
  };
}

/*
 * The paid server-side channels (SMS / WhatsApp). It uses the ACTIVE provider
 * row of mkt_provider_configs and the MessageProviderRegistry of the
 * marketing module, so campaigns and geo offers share one set of provider
 * settings, credentials and adapters.
 */
@Injectable()
export class GeoDeliveryService {
  private readonly logger = new Logger(GeoDeliveryService.name);

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly registry: MessageProviderRegistry,
    private readonly settings: GeoSettingsService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  async activeProvider(
    channel: PaidChannel,
  ): Promise<ProviderConfigRow | null> {
    const row = await this.db()('mkt_provider_configs')
      .withSchema(MKT_APP)
      .where({ channel, is_active: true })
      .select<ProviderConfigRow[]>('*')
      .first();

    return row ?? null;
  }

  async status(): Promise<ProviderStatus[]> {
    const out: ProviderStatus[] = [];

    for (const channel of ['whatsapp', 'sms'] as const) {
      const row = await this.activeProvider(channel);
      const isLog = row?.provider_code === 'log';
      const implemented = row
        ? this.registry.get(row.provider_code) !== undefined
        : false;
      const hasCredentials = row ? row.credentials_enc !== null : false;

      out.push({
        channel,
        provider_code: row?.provider_code ?? null,
        display_name: row?.display_name ?? null,
        is_log_provider: isLog,
        implemented,
        has_credentials: hasCredentials,
        /* a real provider needs credentials; the log provider only records */
        ready: row !== null && implemented && !isLog && hasCredentials,
      });
    }

    return out;
  }

  /* the opt-out link printed in every geo message */
  async optoutUrl(subscriberId: string): Promise<string> {
    const settings = await this.settings.get();
    const ticket = signTicket({
      k: 'opt',
      s: subscriberId,
      exp: ticketExp(YEAR_SECONDS),
    });

    return fillUrl(settings.optout_url_template, ticket);
  }

  offerText(
    locale: 'ar' | 'en',
    offer: OfferRow,
    restaurantName: string,
    optoutUrl: string,
  ): string {
    const ar = locale === 'ar';
    const lines: string[] = [
      `${restaurantName}: ${ar ? offer.title_ar : offer.title_en}`,
      ar ? offer.body_ar : offer.body_en,
    ];

    if (offer.coupon_code)
      lines.push(`${ar ? 'الكود' : 'Code'}: ${offer.coupon_code}`);
    if (offer.link_url) lines.push(offer.link_url);

    lines.push(
      ar
        ? `للإيقاف أرسل STOP أو إلغاء: ${optoutUrl}`
        : `Reply STOP to opt out: ${optoutUrl}`,
    );

    return lines.join('\n');
  }

  /*
   * Hands one message to the active provider of the channel. Never throws:
   * the outcome says what happened. The log provider is NOT called (its log
   * table references campaign messages); the text is written to
   * mkt_message_log with no message id instead, so a developer can read it.
   */
  async sendText(
    channel: PaidChannel,
    destination: string,
    body: string,
    customerId: string | null,
  ): Promise<SendOutcome> {
    const cfg = await this.activeProvider(channel);

    if (!cfg) return failedOutcome('GEO_NO_ACTIVE_PROVIDER');

    return this.sendWithConfig(cfg, channel, destination, body, customerId);
  }

  /*
   * Same as sendText but through a given provider row (active or not): the
   * "send a test message" button of the settings screen uses it to try a
   * provider before it is activated.
   */
  async sendWithConfig(
    cfg: ProviderConfigRow,
    channel: PaidChannel,
    destination: string,
    body: string,
    customerId: string | null,
  ): Promise<SendOutcome> {
    const fail = (
      code: string,
      extra: Partial<SendOutcome> = {},
      providerCode: string | null = null,
    ): SendOutcome => failedOutcome(code, extra, providerCode);

    if (cfg.provider_code === 'log') {
      const id = `log-${randomUUID()}`;

      await this.db()('mkt_message_log')
        .withSchema(MKT_APP)
        .insert({
          message_id: null,
          provider_code: 'log',
          channel,
          destination,
          sender_id: null,
          subject: null,
          body,
          status: 'delivered',
          response: JSON.stringify({ geo: true, providerMessageId: id }),
        });

      return {
        ok: true,
        status: 'delivered',
        provider_code: 'log',
        provider_message_id: id,
        error_code: null,
        retryable: false,
        auth_error: false,
      };
    }

    const provider = this.registry.get(cfg.provider_code);

    if (!provider)
      return fail('MKT_PROVIDER_NOT_IMPLEMENTED', {}, cfg.provider_code);

    let credentials: string | null = null;

    try {
      credentials = cfg.credentials_enc
        ? decryptSecret(cfg.credentials_enc)
        : null;
    } catch {
      return fail(
        'GEO_CREDENTIALS_UNREADABLE',
        { auth_error: true },
        cfg.provider_code,
      );
    }

    try {
      const result = await provider.send({
        messageId: randomUUID(),
        channel,
        destination,
        customerId: customerId ?? '',
        senderId: cfg.sender_id,
        subject: null,
        body,
        segments: channel === 'sms' ? smsSegments(body).segments : 1,
        config: cfg.config,
        credentials,
      });

      return {
        ok: result.ok,
        status: result.ok ? (result.status ?? 'sent') : 'failed',
        provider_code: cfg.provider_code,
        provider_message_id: result.providerMessageId ?? null,
        error_code: result.ok ? null : (result.errorCode ?? 'PROVIDER_ERROR'),
        retryable: result.retryable === true,
        auth_error: result.authError === true,
      };
    } catch (error: unknown) {
      /* never log the body or credentials */
      this.logger.warn(
        `provider ${cfg.provider_code} threw: ${error instanceof Error ? error.name : 'error'}`,
      );

      return fail('PROVIDER_EXCEPTION', { retryable: true }, cfg.provider_code);
    }
  }
}
