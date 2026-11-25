import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import Decimal from 'decimal.js';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { NotificationsService } from '../../notifications/notifications.service';
import type { Paginated } from '../banking.types';
import { APP, BankingSupportService } from '../common/bnk-support.service';
import type {
  ListChequeAlertsQueryDto,
  UpdateChequeAlertConfigDto,
} from '../dto/n8-banking.dto';

const TICK_MS = 15 * 60 * 1000;

export interface ChequeAlertConfigRow {
  id: number;
  is_enabled: boolean;
  days_before_due: number;
  channel_in_app: boolean;
  channel_email: boolean;
  updated_by: string | null;
  updated_at: Date;
}

export type ChequeAlertEmailStatus =
  'queued' | 'not_configured' | 'no_recipients' | 'failed';

export interface ChequeAlertLogRow {
  id: string;
  cheque_id: string;
  alert_date: string;
  severity: 'warning' | 'critical';
  status: 'sent' | 'skipped_no_channel' | 'failed';
  due_date: string;
  days_left: number;
  created_at: Date;
  /* Z2_FIN: channels asked for (in_app,email), the e-mail outcome and the real delivery state */
  notification_id: string | null;
  channels: string;
  email_status: ChequeAlertEmailStatus | null;
  email_error: string | null;
  email_delivery?: Record<string, number>;
}

export interface ChequeAlertRunResult {
  scanned: number;
  sent: number;
  skipped_no_channel: number;
  already_alerted: number;
  /* Z2_FIN */
  failed: number;
  email_queued: number;
  email_not_configured: number;
  email_no_recipients: number;
}

interface DueCheque {
  id: string;
  cheque_no: string;
  amount: string;
  due_date: string;
  days_left: number;
  status: string;
}

/*
 * N8_MISC / FR-CHQ-005 - alert before the due date of issued cheques
 * (pending or deposited). One alert per cheque per day (unique log row),
 * critical once overdue. Z2_FIN: the e-mail channel is real - it goes through
 * the notification delivery queue (SMTP, retries). The log keeps the honest
 * outcome: email_status queued / not_configured / no_recipients / failed, and
 * the list adds the delivery counts (sent / failed ...) of the queued mails.
 */
@Injectable()
export class ChequeAlertsService {
  private readonly logger = new Logger(ChequeAlertsService.name);

  constructor(
    private readonly support: BankingSupportService,
    private readonly notifications: NotificationsService,
  ) {}

  async getConfig(): Promise<ChequeAlertConfigRow> {
    const db = this.support.db();
    const row = await db('chq_alert_config')
      .withSchema(APP)
      .where({ id: 1 })
      .select<ChequeAlertConfigRow[]>('*')
      .first();

    if (row) return row;

    await db('chq_alert_config')
      .withSchema(APP)
      .insert({ id: 1 })
      .onConflict('id')
      .ignore();

    const created = await db('chq_alert_config')
      .withSchema(APP)
      .where({ id: 1 })
      .select<ChequeAlertConfigRow[]>('*')
      .first();

    if (!created) throw new Error('chq_alert_config row could not be created');

    return created;
  }

  async updateConfig(
    dto: UpdateChequeAlertConfigDto,
    user: AuthenticatedUserContext,
  ): Promise<ChequeAlertConfigRow> {
    await this.getConfig();

    const patch: Record<string, unknown> = {
      updated_by: user.claims.sub,
      updated_at: new Date(),
    };

    if (dto.is_enabled !== undefined) patch.is_enabled = dto.is_enabled;
    if (dto.days_before_due !== undefined)
      patch.days_before_due = dto.days_before_due;
    if (dto.channel_in_app !== undefined)
      patch.channel_in_app = dto.channel_in_app;
    if (dto.channel_email !== undefined)
      patch.channel_email = dto.channel_email;

    await this.support
      .db()('chq_alert_config')
      .withSchema(APP)
      .where({ id: 1 })
      .update(patch);
    await this.support.event(
      this.support.db(),
      'chq_alert_config',
      '00000000-0000-0000-0000-000000000001',
      'alert_config.updated',
      user.claims.sub,
      patch,
    );

    return this.getConfig();
  }

  async list(
    query: ListChequeAlertsQueryDto,
  ): Promise<Paginated<ChequeAlertLogRow>> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const base = this.support.db()('chq_alert_log').withSchema(APP);

    if (query.severity) base.andWhere('severity', query.severity);
    if (query.from) base.andWhere('alert_date', '>=', query.from);

    const [{ count }] = await base
      .clone()
      .count<{ count: string }[]>('id as count');
    const items = await base
      .clone()
      .select<ChequeAlertLogRow[]>('*')
      .orderBy('alert_date', 'desc')
      .orderBy('severity', 'desc')
      .limit(limit)
      .offset((page - 1) * limit);
    const ids = items.flatMap((item) =>
      item.notification_id ? [item.notification_id] : [],
    );

    if (ids.length > 0) {
      /* what really happened to the e-mails after they were queued */
      const delivered = await this.support
        .db()('ntf_deliveries')
        .withSchema(APP)
        .whereIn('notification_id', ids)
        .andWhere({ channel: 'email' })
        .select('notification_id', 'status')
        .count<{ notification_id: string; status: string; n: string }[]>({
          n: 'id',
        })
        .groupBy('notification_id', 'status');

      for (const item of items) {
        if (!item.notification_id) continue;

        item.email_delivery = Object.fromEntries(
          delivered
            .filter((row) => row.notification_id === item.notification_id)
            .map((row) => [row.status, Number(row.n)]),
        );
      }
    }

    return { items, total: Number(count), page, limit };
  }

  /* idempotent per day: safe to run any number of times */
  async run(): Promise<ChequeAlertRunResult> {
    const config = await this.getConfig();
    const result: ChequeAlertRunResult = {
      scanned: 0,
      sent: 0,
      skipped_no_channel: 0,
      already_alerted: 0,
      failed: 0,
      email_queued: 0,
      email_not_configured: 0,
      email_no_recipients: 0,
    };

    if (!config.is_enabled) return result;

    const db = this.support.db();
    const due = await db.raw<{ rows: DueCheque[] }>(
      `SELECT c.id, c.cheque_no::text AS cheque_no, c.amount::text AS amount,
              c.due_date::text AS due_date, c.status,
              (c.due_date - CURRENT_DATE)::int AS days_left
         FROM ${APP}.chq_issued_cheques c
        WHERE c.status IN ('pending', 'deposited')
          AND c.due_date <= CURRENT_DATE + (?::int)`,
      [config.days_before_due],
    );

    for (const cheque of due.rows) {
      result.scanned += 1;

      const severity = cheque.days_left < 0 ? 'critical' : 'warning';
      const asked = [
        config.channel_in_app ? 'in_app' : '',
        config.channel_email ? 'email' : '',
      ].filter((name) => name !== '');
      const usable = asked.length > 0;
      const inserted = await db('chq_alert_log')
        .withSchema(APP)
        .insert({
          cheque_id: cheque.id,
          alert_date: db.raw('CURRENT_DATE'),
          severity,
          status: usable ? 'sent' : 'skipped_no_channel',
          due_date: cheque.due_date,
          days_left: cheque.days_left,
          channels: usable ? asked.join(',') : 'none',
        })
        .onConflict(['cheque_id', 'alert_date'])
        .ignore()
        .returning<{ id: string }[]>('id');

      if (inserted.length === 0) {
        result.already_alerted += 1;
        continue;
      }

      if (!usable) {
        result.skipped_no_channel += 1;
        continue;
      }

      const outcome = await this.notifications.notifySafe({
        type: 'pos.cheque_due',
        params: {
          kind: 'issued_cheque',
          cheque_no: cheque.cheque_no,
          amount: new Decimal(cheque.amount).toFixed(3),
          due_date: cheque.due_date,
          days_left: cheque.days_left,
          severity,
        },
        entity: {
          kind: 'chq_issued_cheque',
          id: cheque.id,
          label: cheque.cheque_no,
        },
        recipients: {
          permissions: [{ code: 'chq.alert.view', branchId: null }],
        },
        dedupeKey: `chq_due:${cheque.id}:${new Date().toISOString().slice(0, 10)}`,
        /* the e-mail switch of the alert config forces the e-mail channel */
        deliver: { in_app: config.channel_in_app, email: config.channel_email },
      });
      let emailStatus: ChequeAlertEmailStatus | null = null;

      if (config.channel_email) {
        if (outcome === null) emailStatus = 'failed';
        else if (outcome.email.queued > 0) emailStatus = 'queued';
        else if (outcome.email.skipped > 0) emailStatus = 'not_configured';
        else emailStatus = 'no_recipients';
      }

      await db('chq_alert_log')
        .withSchema(APP)
        .where({ id: inserted[0].id })
        .update({
          status: outcome === null ? 'failed' : 'sent',
          notification_id: outcome ? outcome.notification_id : null,
          email_status: emailStatus,
          email_error:
            emailStatus === 'not_configured'
              ? 'E-mail channel is not configured or not enabled (Settings > Notifications > Channels, SMTP in the server environment).'
              : emailStatus === 'failed'
                ? 'The alert could not be created.'
                : null,
        });

      if (outcome === null) result.failed += 1;
      else result.sent += 1;

      if (emailStatus === 'queued') result.email_queued += 1;
      else if (emailStatus === 'not_configured')
        result.email_not_configured += 1;
      else if (emailStatus === 'no_recipients') result.email_no_recipients += 1;
    }

    return result;
  }

  logFailure(error: unknown): void {
    this.logger.error(`Cheque alert job failed: ${String(error)}`);
  }
}

/* the daily timer (plain setInterval, like the PUR and CRM jobs) */
@Injectable()
export class ChequeJobsService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private timer: NodeJS.Timeout | null = null;
  private lastDaily = '';

  constructor(private readonly alerts: ChequeAlertsService) {}

  onApplicationBootstrap(): void {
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
    const today = new Date().toISOString().slice(0, 10);

    if (this.lastDaily === today) return;

    this.lastDaily = today;

    try {
      await this.alerts.run();
    } catch (error) {
      this.alerts.logFailure(error);
    }
  }
}
