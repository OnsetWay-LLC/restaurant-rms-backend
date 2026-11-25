import { createHmac, timingSafeEqual } from 'crypto';

import {
  ForbiddenException,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';
import type { ProviderConfigRow } from '../marketing/common/mkt-types';
import { decryptSecret } from '../marketing/common/mkt-util';
import { ConsentsService } from '../marketing/consents/consents.service';
import { STOP_KEYWORDS } from '../marketing/marketing.constants';
import type { MessageChannel } from '../marketing/marketing.constants';
import { SuppressionsService } from '../marketing/suppressions/suppressions.service';

import { GeoConsentService } from './geo-consent.service';
import { GeoSettingsService } from './geo-settings.service';
import { isRecord, parseObject, str } from './geo-util';
import {
  API_PREFIX,
  APP,
  EXTRA_STOP_WORDS,
  STOP_ALL_WORDS,
} from './geo.constants';

export type InboundAction = 'opted_out_channel' | 'opted_out_all' | 'ignored';

type DeliveryEvent = 'delivered' | 'read' | 'failed' | 'sent';

function safeEqualHex(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);

  return x.length === y.length && timingSafeEqual(x, y);
}

/* "Stop!" -> "stop" */
function normalizeWord(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[.!?,؟،]+/g, '')
    .replace(/\s+/g, ' ');
}

function normalizePhone(raw: string): string {
  const cleaned = raw
    .replace(/^whatsapp:/i, '')
    .replace(/[\s()-]/g, '')
    .replace(/^00/, '+');

  return cleaned.startsWith('+') ? cleaned : `+${cleaned}`;
}

/*
 * Inbound events of the vendor-native webhooks (Twilio, Meta WhatsApp Cloud):
 * delivery status and the customer's replies. The signature is verified with
 * the secrets saved on the provider row; a missing or wrong signature is 401.
 * A STOP reply withdraws the consent and puts the number on the shared
 * suppression list (the same list campaigns check before every send).
 */
@Injectable()
export class GeoWebhooksService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly settings: GeoSettingsService,
    private readonly consent: GeoConsentService,
    private readonly marketingConsents: ConsentsService,
    private readonly suppressions: SuppressionsService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  private async providerRow(
    channel: MessageChannel,
    code: string,
  ): Promise<{
    row: ProviderConfigRow;
    credentials: Record<string, unknown>;
  } | null> {
    const row = await this.db()('mkt_provider_configs')
      .withSchema(APP)
      .where({ channel, provider_code: code })
      .select<ProviderConfigRow[]>('*')
      .first();

    if (!row || !row.credentials_enc) return null;

    try {
      const credentials = parseObject(decryptSecret(row.credentials_enc));

      return credentials ? { row, credentials } : null;
    } catch {
      return null;
    }
  }

  private reject(): never {
    throw new UnauthorizedException({
      code: 'INVALID_SIGNATURE',
      message: 'The webhook signature is missing or wrong.',
    });
  }

  /* --------------------------------- Twilio --------------------------------- */

  /* Twilio: base64(HMAC-SHA1(auth_token, url + sorted key/value pairs)) */
  verifyTwilio(
    url: string,
    params: Record<string, unknown>,
    authToken: string,
    signature: string,
  ): boolean {
    const data = Object.keys(params)
      .sort()
      .reduce((acc, key) => {
        const v = params[key];

        return typeof v === 'string' ? `${acc}${key}${v}` : acc;
      }, url);
    const expected = createHmac('sha1', authToken)
      .update(data, 'utf8')
      .digest('base64');

    return safeEqualHex(expected, signature);
  }

  private async twilioUrl(
    channel: 'sms' | 'whatsapp',
    kind: 'inbound' | 'status',
  ): Promise<string> {
    const base = (await this.settings.get()).public_base_url;

    if (!base) {
      throw new ServiceUnavailableException({
        code: 'GEO_PUBLIC_URL_MISSING',
        message:
          'Set public_base_url in the geo settings so Twilio signatures can be checked.',
      });
    }

    return `${base.replace(/\/+$/, '')}${API_PREFIX}/public/geo/webhooks/twilio/${channel}/${kind}`;
  }

  private async twilioCheck(
    channel: 'sms' | 'whatsapp',
    kind: 'inbound' | 'status',
    signature: string | undefined,
    params: Record<string, unknown>,
  ): Promise<string> {
    const code = channel === 'sms' ? 'twilio_sms' : 'twilio_whatsapp';
    const found = await this.providerRow(channel, code);
    const token = found ? str(found.credentials.auth_token) : null;

    if (!found || !token || !signature) return this.reject();

    const url = await this.twilioUrl(channel, kind);

    if (!this.verifyTwilio(url, params, token, signature)) return this.reject();

    return code;
  }

  async twilioInbound(
    channel: 'sms' | 'whatsapp',
    signature: string | undefined,
    params: Record<string, unknown>,
  ): Promise<{ action: InboundAction }> {
    await this.twilioCheck(channel, 'inbound', signature, params);

    const from = str(params.From);
    const body = str(params.Body);

    if (!from || !body) return { action: 'ignored' };

    return {
      action: await this.handleInbound(channel, normalizePhone(from), body),
    };
  }

  async twilioStatus(
    channel: 'sms' | 'whatsapp',
    signature: string | undefined,
    params: Record<string, unknown>,
  ): Promise<{ ok: true }> {
    const code = await this.twilioCheck(channel, 'status', signature, params);
    const id = str(params.MessageSid);
    const status = str(params.MessageStatus);

    if (id && status) {
      const map: Record<string, DeliveryEvent> = {
        sent: 'sent',
        delivered: 'delivered',
        read: 'read',
        failed: 'failed',
        undelivered: 'failed',
      };
      const event = map[status];

      if (event) await this.applyStatus(code, id, event, str(params.ErrorCode));
    }

    return { ok: true };
  }

  /* ----------------------------- Meta WhatsApp Cloud ----------------------------- */

  /* GET handshake: echo hub.challenge when the verify token matches */
  async metaVerify(
    mode: string | undefined,
    token: string | undefined,
    challenge: string | undefined,
  ): Promise<string> {
    const found = await this.providerRow('whatsapp', 'meta_whatsapp');
    const expected = found ? str(found.credentials.verify_token) : null;

    if (
      mode !== 'subscribe' ||
      !expected ||
      !token ||
      !challenge ||
      !safeEqualHex(expected, token)
    ) {
      throw new ForbiddenException({
        code: 'GEO_VERIFY_FAILED',
        message: 'The verify token is wrong.',
      });
    }

    return challenge;
  }

  async metaEvent(
    signatureHeader: string | undefined,
    raw: Buffer | undefined,
    body: Record<string, unknown>,
  ): Promise<{ ok: true }> {
    if (!raw) {
      throw new ServiceUnavailableException({
        code: 'GEO_RAW_BODY_UNAVAILABLE',
        message:
          'The server must run with rawBody enabled (main.ts) to verify Meta signatures.',
      });
    }

    const found = await this.providerRow('whatsapp', 'meta_whatsapp');
    const secret = found ? str(found.credentials.app_secret) : null;

    if (!secret || !signatureHeader || !signatureHeader.startsWith('sha256='))
      return this.reject();

    const expected = createHmac('sha256', secret).update(raw).digest('hex');

    if (!safeEqualHex(expected, signatureHeader.slice('sha256='.length)))
      return this.reject();

    const entries = Array.isArray(body.entry) ? (body.entry as unknown[]) : [];

    for (const entry of entries) {
      if (!isRecord(entry) || !Array.isArray(entry.changes)) continue;

      for (const change of entry.changes as unknown[]) {
        if (!isRecord(change) || !isRecord(change.value)) continue;

        await this.metaValue(change.value);
      }
    }

    return { ok: true };
  }

  private async metaValue(value: Record<string, unknown>): Promise<void> {
    const messages = Array.isArray(value.messages)
      ? (value.messages as unknown[])
      : [];

    for (const m of messages) {
      if (!isRecord(m)) continue;

      const from = str(m.from);
      const text = isRecord(m.text) ? str(m.text.body) : null;

      /* quick-reply buttons carry their label in button.text */
      const button = isRecord(m.button) ? str(m.button.text) : null;
      const word = text ?? button;

      if (from && word)
        await this.handleInbound('whatsapp', normalizePhone(from), word);
    }

    const statuses = Array.isArray(value.statuses)
      ? (value.statuses as unknown[])
      : [];

    for (const s of statuses) {
      if (!isRecord(s)) continue;

      const id = str(s.id);
      const status = str(s.status);

      if (!id || !status) continue;
      if (
        status !== 'sent' &&
        status !== 'delivered' &&
        status !== 'read' &&
        status !== 'failed'
      )
        continue;

      const errors = Array.isArray(s.errors) ? (s.errors as unknown[]) : [];
      const first = errors[0];
      const errorCode =
        isRecord(first) && typeof first.code === 'number'
          ? `META_${first.code}`
          : null;

      await this.applyStatus('meta_whatsapp', id, status, errorCode);
    }
  }

  /* ---------------------------------- shared ---------------------------------- */

  /*
   * A reply from a customer. STOP words withdraw consent on the channel the
   * reply came in on; "STOP ALL" withdraws everything (location offers and
   * wallet pass too). Other replies are ignored (there is no inbox).
   */
  async handleInbound(
    channel: 'sms' | 'whatsapp',
    phone: string,
    text: string,
  ): Promise<InboundAction> {
    const word = normalizeWord(text);
    const stopAll = STOP_ALL_WORDS.includes(word);
    const stop =
      stopAll ||
      STOP_KEYWORDS.includes(word) ||
      EXTRA_STOP_WORDS.includes(word);

    if (!stop) return 'ignored';

    await this.suppressions.addSilently(
      'phone',
      phone,
      stopAll ? 'all' : channel,
      'unsubscribed',
      'inbound_keyword',
    );

    const handled = new Set<string>();

    for (const sub of await this.consent.byPhone(phone)) {
      await this.consent.optOut(
        sub,
        stopAll ? 'all' : [channel],
        'inbound_keyword',
      );

      if (sub.customer_id) handled.add(sub.customer_id);
    }

    const customer = await this.db()('crm_customers')
      .withSchema(APP)
      .where({ phone })
      .whereNull('anonymized_at')
      .select<{ id: string }[]>('id')
      .first();

    if (customer && !handled.has(customer.id)) {
      const channels: MessageChannel[] = stopAll
        ? ['sms', 'whatsapp', 'email', 'push']
        : [channel];

      for (const c of channels) {
        await this.marketingConsents.withdraw(
          customer.id,
          c,
          'inbound_keyword',
          'unsubscribed',
          null,
        );
      }
    }

    return stopAll ? 'opted_out_all' : 'opted_out_channel';
  }

  /* delivery receipts update both geo offers and campaign messages */
  async applyStatus(
    providerCode: string,
    providerMessageId: string,
    event: DeliveryEvent,
    errorCode: string | null,
  ): Promise<void> {
    const now = this.db().fn.now();

    if (event === 'delivered' || event === 'read') {
      await this.db()('mkt_geo_deliveries')
        .withSchema(APP)
        .where({ provider_message_id: providerMessageId })
        .whereIn('status', ['sent', 'delivered'])
        .update({ status: 'delivered', updated_at: now });
      await this.db()('mkt_messages')
        .withSchema(APP)
        .where({ provider_message_id: providerMessageId })
        .whereIn('status', ['sent', 'delivered'])
        .update({ status: 'delivered', delivered_at: now, updated_at: now });

      if (event === 'read') {
        await this.db().raw(
          `UPDATE ${APP}.mkt_messages SET opened_at = COALESCE(opened_at, now()), updated_at = now()
            WHERE provider_message_id = ?`,
          [providerMessageId],
        );
      }

      return;
    }

    if (event === 'failed') {
      await this.db()('mkt_geo_deliveries')
        .withSchema(APP)
        .where({ provider_message_id: providerMessageId })
        .update({
          status: 'failed',
          error_code: errorCode ?? providerCode,
          updated_at: now,
        });
      await this.db()('mkt_messages')
        .withSchema(APP)
        .where({ provider_message_id: providerMessageId })
        .update({
          status: 'failed',
          failed_at: now,
          error_code: errorCode ?? providerCode,
          updated_at: now,
        });
    }
  }
}
