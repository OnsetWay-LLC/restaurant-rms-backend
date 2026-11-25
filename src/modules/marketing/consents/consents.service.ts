import {
  GoneException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { DatabaseService } from '../../../database/database.service';
import { randomToken, rowsOf, sha256Hex } from '../common/mkt-util';
import type { RecordConsentDto, UnsubscribeDto } from '../dto/marketing.dto';
import { APP, CHANNELS } from '../marketing.constants';
import type { MessageChannel } from '../marketing.constants';
import { MktSettingsService } from '../settings/settings.service';

export interface ConsentRow {
  id: string;
  seq: string;
  customer_id: string;
  channel: MessageChannel;
  status: 'granted' | 'withdrawn';
  source: string;
  consent_text: string | null;
  ip_address: string | null;
  reason: string | null;
  expires_at: Date | null;
  campaign_id: string | null;
  recorded_by: string | null;
  recorded_at: Date;
}

export interface ConsentState {
  channel: MessageChannel;
  /* true only when the latest record is "granted" and has not expired */
  active: boolean;
  status: 'granted' | 'withdrawn' | 'none';
  expired: boolean;
  recorded_at: Date | null;
  expires_at: Date | null;
  source: string | null;
}

/*
 * SQL used by the audience and the sender: the customer's CURRENT marketing
 * consent on a channel is the newest mkt_consents row (highest seq); it must
 * be "granted" and not expired (BR-MKT-03). `alias` is the crm_customers alias.
 */
export function consentActiveSql(alias: string): string {
  return `EXISTS (
    SELECT 1 FROM ${APP}.mkt_consents k
     WHERE k.customer_id = ${alias}.id
       AND k.channel = ?
       AND k.status = 'granted'
       AND (k.expires_at IS NULL OR k.expires_at > now())
       AND k.seq = (
         SELECT max(k2.seq) FROM ${APP}.mkt_consents k2
          WHERE k2.customer_id = k.customer_id AND k2.channel = k.channel))`;
}

/*
 * Marketing consent (FR-MKT-010): a per-channel opt-in / opt-out history,
 * separate from the CRM data-processing consent (crm_customers.consent_*).
 * Rows are never updated or deleted; a withdrawal is a new row.
 */
@Injectable()
export class ConsentsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly settings: MktSettingsService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  private async assertCustomer(customerId: string): Promise<void> {
    const row = await this.db()('crm_customers')
      .withSchema(APP)
      .where({ id: customerId })
      .whereNull('anonymized_at')
      .select<{ id: string }[]>('id')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'CRM_CUSTOMER_NOT_FOUND',
        message: 'Customer was not found.',
      });
    }
  }

  async record(
    dto: RecordConsentDto,
    user: AuthenticatedUserContext,
  ): Promise<{ items: ConsentRow[] }> {
    if (!dto.source) {
      throw new UnprocessableEntityException({
        code: 'CONSENT_SOURCE_REQUIRED',
        message: 'The source of the consent is required.',
      });
    }

    await this.assertCustomer(dto.customer_id);

    const status = dto.status ?? 'granted';
    let expiresAt: Date | null = dto.expires_at
      ? new Date(dto.expires_at)
      : null;

    if (status === 'granted' && !expiresAt) {
      const s = await this.settings.get();

      if (s.consent_validity_months) {
        expiresAt = new Date();
        expiresAt.setMonth(expiresAt.getMonth() + s.consent_validity_months);
      }
    }

    if (status === 'withdrawn') expiresAt = null;

    const items: ConsentRow[] = [];

    for (const channel of [...new Set(dto.channels)]) {
      const [row] = await this.db()('mkt_consents')
        .withSchema(APP)
        .insert({
          customer_id: dto.customer_id,
          channel,
          status,
          source: dto.source,
          consent_text: dto.consent_text ?? null,
          ip_address: dto.ip_address ?? null,
          reason: dto.reason ?? null,
          expires_at: expiresAt,
          recorded_by: user.claims.sub,
        })
        .returning<ConsentRow[]>('*');

      items.push(row);
    }

    return { items };
  }

  async withdraw(
    customerId: string,
    channel: MessageChannel,
    source: string,
    reason: string | null,
    recordedBy: string | null,
    campaignId: string | null = null,
  ): Promise<ConsentRow> {
    const [row] = await this.db()('mkt_consents')
      .withSchema(APP)
      .insert({
        customer_id: customerId,
        channel,
        status: 'withdrawn',
        source,
        reason,
        campaign_id: campaignId,
        recorded_by: recordedBy,
      })
      .returning<ConsentRow[]>('*');

    return row;
  }

  async withdrawByStaff(
    customerId: string,
    channel: MessageChannel,
    source: string | undefined,
    reason: string | undefined,
    user: AuthenticatedUserContext,
  ): Promise<ConsentRow> {
    await this.assertCustomer(customerId);

    return this.withdraw(
      customerId,
      channel,
      source ?? 'staff',
      reason ?? null,
      user.claims.sub,
    );
  }

  async history(customerId: string): Promise<{ items: ConsentRow[] }> {
    await this.assertCustomer(customerId);

    const items = await this.db()('mkt_consents')
      .withSchema(APP)
      .where({ customer_id: customerId })
      .select<ConsentRow[]>('*')
      .orderBy('seq', 'desc');

    return { items };
  }

  async state(
    customerId: string,
  ): Promise<{ customer_id: string; channels: ConsentState[] }> {
    await this.assertCustomer(customerId);

    const latest = await this.db()('mkt_consents as k')
      .withSchema(APP)
      .where('k.customer_id', customerId)
      .whereRaw(
        `k.seq = (SELECT max(k2.seq) FROM ${APP}.mkt_consents k2 WHERE k2.customer_id = k.customer_id AND k2.channel = k.channel)`,
      )
      .select<ConsentRow[]>('k.*');
    const byChannel = new Map(latest.map((r) => [r.channel, r]));
    const now = Date.now();

    return {
      customer_id: customerId,
      channels: CHANNELS.map((channel): ConsentState => {
        const r = byChannel.get(channel);

        if (!r) {
          return {
            channel,
            active: false,
            status: 'none',
            expired: false,
            recorded_at: null,
            expires_at: null,
            source: null,
          };
        }

        const expired =
          r.status === 'granted' &&
          r.expires_at !== null &&
          new Date(r.expires_at).getTime() <= now;

        return {
          channel,
          active: r.status === 'granted' && !expired,
          status: r.status,
          expired,
          recorded_at: r.recorded_at,
          expires_at: r.expires_at,
          source: r.source,
        };
      }),
    };
  }

  /* is there a current granted consent right now? (used at delivery time) */
  async hasConsent(
    customerId: string,
    channel: MessageChannel,
  ): Promise<boolean> {
    const result: unknown = await this.db().raw(
      `SELECT 1 AS ok FROM ${APP}.crm_customers c WHERE c.id = ? AND ${consentActiveSql('c')}`,
      [customerId, channel],
    );

    return rowsOf<{ ok: number }>(result).length > 0;
  }

  /* ------------------------- unsubscribe tokens ------------------------- */

  async createUnsubscribeToken(
    customerId: string,
    messageId: string | null,
    campaignId: string | null,
    channel: MessageChannel | null,
  ): Promise<string> {
    const s = await this.settings.get();
    const token = randomToken(24);
    const expires = new Date(Date.now() + s.token_ttl_days * 86_400_000);

    await this.db()('mkt_unsubscribe_tokens')
      .withSchema(APP)
      .insert({
        token_hash: sha256Hex(token),
        customer_id: customerId,
        message_id: messageId,
        campaign_id: campaignId,
        channel,
        expires_at: expires,
      });

    return token;
  }

  private async findToken(token: string): Promise<{
    id: string;
    customer_id: string;
    campaign_id: string | null;
    channel: MessageChannel | null;
    expires_at: Date;
    used_at: Date | null;
  }> {
    const row = await this.db()('mkt_unsubscribe_tokens')
      .withSchema(APP)
      .where({ token_hash: sha256Hex(token) })
      .select<
        {
          id: string;
          customer_id: string;
          campaign_id: string | null;
          channel: MessageChannel | null;
          expires_at: Date;
          used_at: Date | null;
        }[]
      >('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'UNSUBSCRIBE_TOKEN_NOT_FOUND',
        message: 'The link is not valid.',
      });
    }

    if (new Date(row.expires_at).getTime() <= Date.now()) {
      throw new GoneException({
        code: 'TOKEN_EXPIRED',
        message: 'The unsubscribe link has expired.',
      });
    }

    return row;
  }

  async publicInfo(token: string) {
    const t = await this.findToken(token);
    const customer = await this.db()('crm_customers')
      .withSchema(APP)
      .where({ id: t.customer_id })
      .select<{ name: string }[]>('name')
      .first();
    const state = await this.state(t.customer_id);
    const name = customer?.name ?? '';

    return {
      customer_name_masked: name ? `${name.slice(0, 1)}***` : '***',
      channels: state.channels.filter((c) => c.active).map((c) => c.channel),
      preselected_channel: t.channel,
    };
  }

  /* the public page action: withdraws within the same request (< 2 s) */
  async executeUnsubscribe(token: string, dto: UnsubscribeDto) {
    const t = await this.findToken(token);
    const state = await this.state(t.customer_id);
    const wanted = dto.channels ?? CHANNELS.slice();
    const done: MessageChannel[] = [];

    for (const c of state.channels) {
      if (!wanted.includes(c.channel) || !c.active) continue;

      await this.withdraw(
        t.customer_id,
        c.channel,
        'unsubscribe_link',
        'customer used unsubscribe link',
        null,
        t.campaign_id,
      );
      done.push(c.channel);
    }

    await this.db()('mkt_unsubscribe_tokens')
      .withSchema(APP)
      .where({ id: t.id })
      .update({ used_at: this.db().fn.now() });

    return { done: true, withdrawn_channels: done };
  }
}
