import {
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';
import { MailService } from '../../../mail/mail.service';
import type { ListDeliveriesQueryDto } from '../dto/ntf-channels.dto';

import { NtfChannelsService } from './ntf-channels.service';
import { renderNotificationText } from './ntf-text';
import { PushDispatcherService } from './push-dispatcher.service';
import { errorText, isRecord } from './push.types';
import type { PushPlatform, PushProviderCode } from './push.types';

const APP = 'app';
const TICK_MS = 30000;
const BATCH = 50;
const MAX_ATTEMPTS = 5;
const BACKOFF_MINUTES = [1, 5, 30, 120, 360];

type Db = Knex | Knex.Transaction;

export interface NewDelivery {
  notification_id: string;
  user_id: string;
  channel: 'email' | 'push';
  status: 'pending' | 'skipped';
  last_error?: string;
}

export interface DeliveryRow {
  id: string;
  notification_id: string;
  user_id: string;
  channel: 'email' | 'push';
  status: 'pending' | 'sent' | 'failed' | 'skipped' | 'dead';
  attempts: number;
  next_attempt_at: Date;
  last_error: string | null;
  provider: string | null;
  provider_ref: string | null;
  detail: Record<string, unknown> | null;
  created_at: Date;
  sent_at: Date | null;
}

export interface DeliveryView extends DeliveryRow {
  user_name: string | null;
  notification_type: string;
}

export interface DeliveryPage {
  items: DeliveryView[];
  total: number;
  page: number;
  limit: number;
  counts: Record<string, number>;
}

export interface DeliveryRunResult {
  claimed: number;
  sent: number;
  failed: number;
  skipped: number;
  deferred: number;
  dead: number;
}

interface Context {
  type: string;
  priority: string;
  params: Record<string, unknown>;
  entity_kind: string | null;
  entity_id: string | null;
  entity_label: string | null;
  email: string | null;
  locale_code: string | null;
  quiet_enabled: boolean | null;
  quiet_from: string | null;
  quiet_to: string | null;
  local_time: string | null;
}

interface DeviceLite {
  id: string;
  platform: PushPlatform;
  provider: PushProviderCode;
  token: string;
  app_id: string | null;
}

type Outcome =
  | {
      kind: 'sent';
      provider: string;
      ref: string | null;
      detail: Record<string, unknown>;
    }
  | { kind: 'skipped'; reason: string }
  | { kind: 'retry'; error: string; permanent: boolean }
  | { kind: 'defer' };

/* "HH:MM" window, may wrap midnight */
export function insideQuietHours(
  from: string | null,
  to: string | null,
  local: string | null,
): boolean {
  if (!from || !to || !local) return false;

  const now = local.slice(0, 5);

  if (from === to) return false;

  return from < to ? now >= from && now < to : now >= from || now < to;
}

/*
 * Z2_FIN - the delivery queue of the e-mail and push channels. The in-app
 * inbox is written by NotificationsService.notify() in the business
 * transaction; e-mail / push rows are queued with it (same transaction) and
 * sent here, with retries (1, 5, 30, 120, 360 minutes), a dead-letter state
 * and honest statuses: "sent" only when the provider accepted the message,
 * "skipped" when the channel is not configured / the user has no address or
 * device. A 15-second lease prevents two workers taking the same row.
 * Disable the timer with NTF_DELIVERY_DISABLED=true.
 */
@Injectable()
export class NtfDeliveryService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(NtfDeliveryService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly channels: NtfChannelsService,
    private readonly mail: MailService,
    private readonly push: PushDispatcherService,
  ) {}

  onApplicationBootstrap(): void {
    if (process.env.NTF_DELIVERY_DISABLED === 'true') return;

    this.timer = setInterval(() => {
      void this.tick();
    }, TICK_MS);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);

    this.timer = null;
  }

  async tick(): Promise<void> {
    if (this.running) return;

    this.running = true;

    try {
      await this.process();
    } catch (error) {
      this.logger.error(`Delivery run failed: ${errorText(error)}`);
    } finally {
      this.running = false;
    }
  }

  /* ----------------------------- enqueue ---------------------------- */

  async enqueue(db: Db, rows: NewDelivery[]): Promise<void> {
    if (rows.length === 0) return;

    await db('ntf_deliveries')
      .withSchema(APP)
      .insert(
        rows.map((row) => ({
          notification_id: row.notification_id,
          user_id: row.user_id,
          channel: row.channel,
          status: row.status,
          last_error: row.last_error ?? null,
          provider: null,
        })),
      )
      .onConflict(['notification_id', 'user_id', 'channel'])
      .ignore();
  }

  /* ------------------------------ worker ---------------------------- */

  async process(limit: number = BATCH): Promise<DeliveryRunResult> {
    const result: DeliveryRunResult = {
      claimed: 0,
      sent: 0,
      failed: 0,
      skipped: 0,
      deferred: 0,
      dead: 0,
    };
    const db = this.databaseService.getConnection();
    const claimed = await db.raw<{ rows: DeliveryRow[] }>(
      `UPDATE ${APP}.ntf_deliveries d
          SET next_attempt_at = now() + interval '15 seconds'
        WHERE d.id IN (
          SELECT id FROM ${APP}.ntf_deliveries
           WHERE status IN ('pending', 'failed') AND next_attempt_at <= now()
           ORDER BY next_attempt_at
           LIMIT ?
             FOR UPDATE SKIP LOCKED)
      RETURNING d.*`,
      [limit],
    );

    result.claimed = claimed.rows.length;

    for (const row of claimed.rows) {
      let outcome: Outcome;

      try {
        outcome = await this.attempt(db, row);
      } catch (error) {
        outcome = { kind: 'retry', error: errorText(error), permanent: false };
      }

      await this.settle(db, row, outcome, result);
    }

    return result;
  }

  private async settle(
    db: Knex,
    row: DeliveryRow,
    outcome: Outcome,
    result: DeliveryRunResult,
  ): Promise<void> {
    if (outcome.kind === 'sent') {
      await db('ntf_deliveries')
        .withSchema(APP)
        .where({ id: row.id })
        .update({
          status: 'sent',
          attempts: row.attempts + 1,
          provider: outcome.provider,
          provider_ref: outcome.ref,
          detail: JSON.stringify(outcome.detail),
          last_error: null,
          sent_at: new Date(),
        });
      await db.raw(
        `UPDATE ${APP}.ntf_recipients
            SET delivered_channels = array_append(delivered_channels, CAST(? AS varchar))
          WHERE user_id = ? AND CAST(? AS uuid) = ANY(notification_ids)
            AND NOT (CAST(? AS varchar) = ANY(delivered_channels))`,
        [row.channel, row.user_id, row.notification_id, row.channel],
      );
      result.sent += 1;

      return;
    }

    if (outcome.kind === 'skipped') {
      await db('ntf_deliveries')
        .withSchema(APP)
        .where({ id: row.id })
        .update({
          status: 'skipped',
          last_error: outcome.reason.slice(0, 500),
        });
      result.skipped += 1;

      return;
    }

    if (outcome.kind === 'defer') {
      await db('ntf_deliveries')
        .withSchema(APP)
        .where({ id: row.id })
        .update({
          status: 'pending',
          next_attempt_at: db.raw("now() + interval '15 minutes'"),
        });
      result.deferred += 1;

      return;
    }

    const attempts = row.attempts + 1;
    const dead = outcome.permanent || attempts >= MAX_ATTEMPTS;
    const minutes =
      BACKOFF_MINUTES[Math.min(attempts - 1, BACKOFF_MINUTES.length - 1)];

    await db('ntf_deliveries')
      .withSchema(APP)
      .where({ id: row.id })
      .update({
        status: dead ? 'dead' : 'failed',
        attempts,
        last_error: outcome.error.slice(0, 500),
        next_attempt_at: db.raw(`now() + (${minutes} * interval '1 minute')`),
      });

    if (dead) result.dead += 1;
    else result.failed += 1;
  }

  private async attempt(db: Knex, row: DeliveryRow): Promise<Outcome> {
    const context = await this.context(db, row);

    if (!context)
      return { kind: 'skipped', reason: 'NOTIFICATION_OR_USER_GONE' };

    if (
      context.priority !== 'urgent' &&
      context.quiet_enabled &&
      insideQuietHours(context.quiet_from, context.quiet_to, context.local_time)
    ) {
      return { kind: 'defer' };
    }

    const text = renderNotificationText(
      context.type,
      context.params,
      context.entity_label,
      context.locale_code,
    );

    if (row.channel === 'email')
      return this.sendEmail(context, text.title, text.body);

    return this.sendPush(db, row, context, text.title, text.body);
  }

  private async sendEmail(
    context: Context,
    title: string,
    body: string,
  ): Promise<Outcome> {
    if (!context.email) return { kind: 'skipped', reason: 'NO_EMAIL' };

    const ready = await this.channels.readiness();

    if (!ready.email)
      return { kind: 'skipped', reason: 'CHANNEL_NOT_CONFIGURED' };

    try {
      await this.mail.sendNotice(context.email, {
        subject: title,
        title,
        intro: body,
        note: 'Open the system to see the details.',
        text: `${title}\n${body}`,
      });

      return {
        kind: 'sent',
        provider: 'smtp',
        ref: null,
        detail: { to: context.email.replace(/^(.).*(@.*)$/, '$1***$2') },
      };
    } catch (error) {
      const code = this.codeOf(error);

      if (code === 'EMAIL_SERVICE_NOT_CONFIGURED')
        return { kind: 'skipped', reason: code };

      return {
        kind: 'retry',
        error: `${code}: ${errorText(error)}`,
        permanent: false,
      };
    }
  }

  private async sendPush(
    db: Knex,
    row: DeliveryRow,
    context: Context,
    title: string,
    body: string,
  ): Promise<Outcome> {
    const devices = await db('ntf_push_devices')
      .withSchema(APP)
      .where({ user_id: row.user_id, is_active: true })
      .select<DeviceLite[]>('id', 'platform', 'provider', 'token', 'app_id');

    if (devices.length === 0) return { kind: 'skipped', reason: 'NO_DEVICE' };

    const data: Record<string, string> = {
      type: context.type,
      notification_id: row.notification_id,
      entity_kind: context.entity_kind ?? '',
      entity_id: context.entity_id ?? '',
    };
    let accepted = 0;
    let notConfigured = 0;
    let dead = 0;
    let retryable = 0;
    let lastError = '';
    let ref: string | null = null;
    let provider = 'push';

    for (const device of devices) {
      const sent = await this.push.sendStrict(
        {
          platform: device.platform,
          token: device.token,
          provider: device.provider,
          app_id: device.app_id,
        },
        { title, body, data },
      );

      if (sent.ok) {
        accepted += 1;
        ref = ref ?? sent.provider_ref;
        provider = device.provider;
        continue;
      }

      lastError = sent.error ?? 'push failed';

      if (sent.not_configured) {
        notConfigured += 1;
      } else if (sent.invalid_token) {
        dead += 1;
        await db('ntf_push_devices')
          .withSchema(APP)
          .where({ id: device.id })
          .update({ is_active: false, last_error: lastError.slice(0, 300) });
      } else if (sent.retryable) {
        retryable += 1;
      }
    }

    if (accepted > 0) {
      return {
        kind: 'sent',
        provider,
        ref,
        detail: { devices: devices.length, accepted, invalid_tokens: dead },
      };
    }

    if (notConfigured === devices.length)
      return { kind: 'skipped', reason: 'CHANNEL_NOT_CONFIGURED' };

    if (dead === devices.length)
      return { kind: 'skipped', reason: 'ALL_TOKENS_INVALID' };

    return { kind: 'retry', error: lastError, permanent: retryable === 0 };
  }

  private codeOf(error: unknown): string {
    if (typeof error === 'object' && error !== null) {
      const getResponse = (error as { getResponse?: () => unknown })
        .getResponse;

      if (typeof getResponse === 'function') {
        const response = getResponse.call(error);

        if (isRecord(response) && typeof response.code === 'string')
          return response.code;
      }
    }

    return 'EMAIL_DELIVERY_FAILED';
  }

  private async context(
    db: Knex,
    row: DeliveryRow,
  ): Promise<Context | undefined> {
    const result = await db.raw<{ rows: Context[] }>(
      `SELECT n.type, n.priority, n.params, n.entity_kind, n.entity_id, n.entity_label,
              u.email, u.locale_code, p.quiet_enabled, p.quiet_from, p.quiet_to,
              (now() AT TIME ZONE rp.timezone)::time::text AS local_time
         FROM ${APP}.ntf_notifications n
         JOIN ${APP}.sec_users u ON u.id = ?
         LEFT JOIN ${APP}.ntf_user_preferences p ON p.user_id = u.id
         LEFT JOIN LATERAL (SELECT timezone FROM ${APP}.restaurant_profile LIMIT 1) rp ON TRUE
        WHERE n.id = ?`,
      [row.user_id, row.notification_id],
    );

    return result.rows[0];
  }

  /* ------------------------------ admin ----------------------------- */

  async list(query: ListDeliveriesQueryDto): Promise<DeliveryPage> {
    const db = this.databaseService.getConnection();
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const base = db('ntf_deliveries as d').withSchema(APP);

    if (query.status) base.andWhere('d.status', query.status);
    if (query.channel) base.andWhere('d.channel', query.channel);
    if (query.user_id) base.andWhere('d.user_id', query.user_id);

    const [{ count }] = await base
      .clone()
      .count<{ count: string }[]>('d.id as count');
    const items = await base
      .clone()
      .join('ntf_notifications as n', 'n.id', 'd.notification_id')
      .leftJoin('sec_users as u', 'u.id', 'd.user_id')
      .select<DeliveryView[]>(
        'd.*',
        'u.full_name as user_name',
        'n.type as notification_type',
      )
      .orderBy('d.created_at', 'desc')
      .limit(limit)
      .offset((page - 1) * limit);
    const grouped = await db('ntf_deliveries')
      .withSchema(APP)
      .select('status')
      .count<{ status: string; n: string }[]>({ n: 'id' })
      .groupBy('status');

    return {
      items,
      total: Number(count),
      page,
      limit,
      counts: Object.fromEntries(
        grouped.map((entry) => [entry.status, Number(entry.n)]),
      ),
    };
  }

  /* put a failed / dead / skipped delivery back in the queue */
  async retry(id: string): Promise<DeliveryRow> {
    const db = this.databaseService.getConnection();
    const rows = await db('ntf_deliveries')
      .withSchema(APP)
      .where({ id })
      .whereIn('status', ['failed', 'dead', 'skipped'])
      .update({
        status: 'pending',
        attempts: 0,
        next_attempt_at: new Date(),
        last_error: null,
      })
      .returning<DeliveryRow[]>('*');

    if (rows.length === 0) {
      throw new NotFoundException({
        code: 'NTF_DELIVERY_NOT_RETRYABLE',
        message:
          'The delivery does not exist or is not failed / dead / skipped.',
      });
    }

    return rows[0];
  }
}
