import {
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';
import { ConsentsService } from '../consents/consents.service';
import { APP, STOP_KEYWORDS } from '../marketing.constants';
import type { MessageChannel } from '../marketing.constants';
import { ProviderConfigsService } from '../providers/provider-configs.service';
import { SuppressionsService } from '../suppressions/suppressions.service';

/*
 * Normalized provider events. A real provider adapter converts the vendor
 * payload into this shape (see NOTES.md); the endpoint accepts it as is:
 *   { events: [{ provider_message_id, event, error_code? }],
 *     inbound: [{ from, body }] }
 * event: delivered | failed | bounced | opened | clicked | unsubscribed
 */
export interface ProviderEvent {
  provider_message_id: string;
  event: string;
  error_code?: string;
  hard?: boolean;
}

export interface InboundReply {
  from: string;
  body: string;
}

export interface MessageLookup {
  id: string;
  customer_id: string;
  channel: MessageChannel;
  destination: string | null;
  status: string;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseEvents(body: Record<string, unknown>): ProviderEvent[] {
  if (!Array.isArray(body.events)) return [];

  const out: ProviderEvent[] = [];

  for (const e of body.events as unknown[]) {
    if (!isRecord(e)) continue;
    if (
      typeof e.provider_message_id !== 'string' ||
      typeof e.event !== 'string'
    )
      continue;

    out.push({
      provider_message_id: e.provider_message_id,
      event: e.event,
      error_code: typeof e.error_code === 'string' ? e.error_code : undefined,
      hard: e.hard === true,
    });
  }

  return out;
}

function parseInbound(body: Record<string, unknown>): InboundReply[] {
  if (!Array.isArray(body.inbound)) return [];

  const out: InboundReply[] = [];

  for (const e of body.inbound as unknown[]) {
    if (!isRecord(e)) continue;
    if (typeof e.from !== 'string' || typeof e.body !== 'string') continue;

    out.push({ from: e.from, body: e.body });
  }

  return out;
}

/*
 * FR-MKT-002/004 webhooks — delivery, bounce, open and click events, and the
 * STOP keyword. Authenticated by the shared secret stored (hashed) on the
 * provider row, sent in the x-webhook-secret header.
 */
@Injectable()
export class WebhooksService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly providers: ProviderConfigsService,
    private readonly consents: ConsentsService,
    private readonly suppressions: SuppressionsService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  async handle(
    channel: MessageChannel,
    providerCode: string,
    secret: string | undefined,
    body: Record<string, unknown>,
  ): Promise<{ ok: true; events: number; inbound: number }> {
    const cfg = await this.providers.findByWebhookSecret(
      channel,
      providerCode,
      secret,
    );

    if (!cfg) {
      throw new UnauthorizedException({
        code: 'INVALID_SIGNATURE',
        message: 'The webhook secret is missing or wrong.',
      });
    }

    const events = parseEvents(body);
    const inbound = parseInbound(body);

    for (const e of events) await this.applyEvent(e);
    for (const r of inbound) await this.applyInbound(channel, r);

    return { ok: true, events: events.length, inbound: inbound.length };
  }

  private async applyEvent(e: ProviderEvent): Promise<void> {
    const msg = await this.db()('mkt_messages')
      .withSchema(APP)
      .where({ provider_message_id: e.provider_message_id })
      .select<MessageLookup[]>(
        'id',
        'customer_id',
        'channel',
        'destination',
        'status',
      )
      .first();

    if (!msg) return;

    const now = this.db().fn.now();

    switch (e.event) {
      case 'delivered':
        await this.db()('mkt_messages')
          .withSchema(APP)
          .where({ id: msg.id })
          .whereIn('status', ['sent', 'delivered'])
          .update({ status: 'delivered', delivered_at: now, updated_at: now });
        break;
      case 'failed':
      case 'bounced':
        await this.db()('mkt_messages')
          .withSchema(APP)
          .where({ id: msg.id })
          .update({
            status: 'failed',
            failed_at: now,
            error_code: e.error_code ?? e.event,
            updated_at: now,
          });

        /* a hard e-mail bounce is a dead address: never mail it again */
        if (
          e.event === 'bounced' &&
          e.hard &&
          msg.channel === 'email' &&
          msg.destination
        ) {
          await this.suppressions.addSilently(
            'email',
            msg.destination,
            'email',
            'bounce',
            'provider_webhook',
          );
        }

        break;
      case 'opened':
        await this.db().raw(
          `UPDATE ${APP}.mkt_messages SET opened_at = COALESCE(opened_at, now()), updated_at = now() WHERE id = ?`,
          [msg.id],
        );
        break;
      case 'clicked':
        await this.db().raw(
          `UPDATE ${APP}.mkt_messages SET clicked_at = COALESCE(clicked_at, now()),
                  opened_at = COALESCE(opened_at, now()), updated_at = now() WHERE id = ?`,
          [msg.id],
        );
        break;
      case 'unsubscribed':
        await this.optOut(msg.customer_id, msg.channel, 'provider_webhook');
        break;
      default:
        break;
    }
  }

  private async optOut(
    customerId: string,
    channel: MessageChannel,
    source: string,
  ): Promise<void> {
    await this.consents.withdraw(
      customerId,
      channel,
      source,
      'unsubscribed',
      null,
    );
    await this.suppressions.addSilently(
      'customer',
      customerId,
      channel,
      'unsubscribed',
      source,
    );
  }

  /* a reply of "STOP" / "إلغاء" blocks the sender within the request (< 60 s) */
  private async applyInbound(
    channel: MessageChannel,
    r: InboundReply,
  ): Promise<void> {
    const word = r.body.trim().toLowerCase();

    if (!STOP_KEYWORDS.includes(word)) return;

    const phone = r.from.replace(/[\s()-]/g, '').replace(/^00/, '+');
    const customer = await this.db()('crm_customers')
      .withSchema(APP)
      .where({ phone })
      .whereNull('anonymized_at')
      .select<{ id: string }[]>('id')
      .first();

    await this.suppressions.addSilently(
      'phone',
      phone,
      channel,
      'unsubscribed',
      'inbound_keyword',
    );

    if (customer) await this.optOut(customer.id, channel, 'inbound_keyword');
  }

  /* public click tracking: records the click, returns where to go */
  async click(token: string): Promise<string> {
    const msg = await this.db()('mkt_messages')
      .withSchema(APP)
      .where({ tracking_token: token })
      .select<{ id: string; link_url: string | null }[]>('id', 'link_url')
      .first();

    if (!msg || !msg.link_url) {
      throw new NotFoundException({
        code: 'MKT_LINK_NOT_FOUND',
        message: 'The link was not found.',
      });
    }

    await this.db().raw(
      `UPDATE ${APP}.mkt_messages SET clicked_at = COALESCE(clicked_at, now()),
              opened_at = COALESCE(opened_at, now()), updated_at = now() WHERE id = ?`,
      [msg.id],
    );

    return msg.link_url;
  }
}
