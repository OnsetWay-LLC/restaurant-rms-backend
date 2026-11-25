import { Injectable, Logger } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';
import { RestaurantService } from '../../organization/restaurant/restaurant.service';
import { destinationFor } from '../audience/audience.service';
import { BudgetsService } from '../campaigns/budgets.service';
import { CampaignsService } from '../campaigns/campaigns.service';
import type {
  AutomationRow,
  CampaignRow,
  CustomerContact,
  MessageRow,
  SettingsRow,
  TemplateRow,
} from '../common/mkt-types';
import {
  buildVars,
  fillTemplateUrl,
  messageCost,
  rowsOf,
} from '../common/mkt-util';
import { ConsentsService } from '../consents/consents.service';
import { APP } from '../marketing.constants';
import type { MessageChannel } from '../marketing.constants';
import type { ProviderSendResult } from '../providers/message-provider';
import { ProviderConfigsService } from '../providers/provider-configs.service';
import { MessageProviderRegistry } from '../providers/provider-registry.service';
import { MktSettingsService } from '../settings/settings.service';
import { SuppressionsService } from '../suppressions/suppressions.service';
import { TemplatesService } from '../templates/templates.service';

const MAX_ATTEMPTS = 3;
/* the job runs every 30 s: a campaign throttle of N/min is N/2 per cycle */
const CYCLES_PER_MINUTE = 2;

export type Outcome = 'sent' | 'final' | 'requeued' | 'stop';

export interface CycleContext {
  settings: SettingsRow;
  restaurantName: string;
  templates: Map<string, TemplateRow>;
  campaign: CampaignRow | null;
  automations: Map<string, AutomationRow>;
}

const OCCASION_LABELS: Record<string, { ar: string; en: string }> = {
  birthday: { ar: 'عيد ميلادك', en: 'your birthday' },
  anniversary: { ar: 'ذكرى مناسبتك', en: 'your anniversary' },
};

/*
 * The sender. Each cycle it starts the campaigns that are due, claims a
 * throttled batch of queued messages per running campaign (FOR UPDATE SKIP
 * LOCKED, so two overlapping cycles never take the same row), and delivers
 * each one through the active provider after re-checking consent, the
 * suppression list, the frequency cap, quiet hours and the budget (BR-MKT-05).
 */
@Injectable()
export class DispatcherService {
  private readonly logger = new Logger(DispatcherService.name);
  private busy = false;

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly campaigns: CampaignsService,
    private readonly consents: ConsentsService,
    private readonly suppressions: SuppressionsService,
    private readonly templates: TemplatesService,
    private readonly settings: MktSettingsService,
    private readonly budgets: BudgetsService,
    private readonly providers: ProviderConfigsService,
    private readonly registry: MessageProviderRegistry,
    private readonly restaurant: RestaurantService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------- cycle ------------------------------- */

  async runCycle(): Promise<{ started: number; processed: number }> {
    if (this.busy) return { started: 0, processed: 0 };

    this.busy = true;

    try {
      return await this.cycle();
    } finally {
      this.busy = false;
    }
  }

  private async cycle(): Promise<{ started: number; processed: number }> {
    const settings = await this.settings.get();
    const ctx: CycleContext = {
      settings,
      restaurantName: (await this.restaurant.getProfile()).name,
      templates: new Map(),
      campaign: null,
      automations: new Map(),
    };

    /* a crash can leave messages "sending": give them back */
    await this.db().raw(
      `UPDATE ${APP}.mkt_messages SET status = 'queued', updated_at = now()
        WHERE status = 'sending' AND updated_at < now() - interval '5 minutes'`,
    );

    const started = await this.startDueCampaigns();
    const closedUntil = await this.settings.nextOpen(new Date(), settings);

    if (closedUntil !== null) await this.deferMarketing(closedUntil);

    let processed = 0;
    const running = await this.db()('mkt_campaigns')
      .withSchema(APP)
      .where({ status: 'running' })
      .select<CampaignRow[]>('*')
      .orderBy('started_at', 'asc');

    for (const campaign of running) {
      const perMinute =
        campaign.throttle_per_minute ?? settings.default_throttle_per_minute;
      const batch = Math.max(1, Math.ceil(perMinute / CYCLES_PER_MINUTE));

      processed += await this.processBatch(
        { ...ctx, campaign },
        campaign.id,
        batch,
      );
    }

    /* automation messages have no campaign */
    processed += await this.processBatch(
      { ...ctx, campaign: null },
      null,
      Math.max(
        1,
        Math.ceil(settings.default_throttle_per_minute / CYCLES_PER_MINUTE),
      ),
    );

    await this.completeFinished();

    return { started, processed };
  }

  private async startDueCampaigns(): Promise<number> {
    const due = await this.db()('mkt_campaigns')
      .withSchema(APP)
      .where({ status: 'scheduled' })
      .where('scheduled_at', '<=', this.db().fn.now())
      .select<{ id: string }[]>('id');
    let n = 0;

    for (const c of due) {
      try {
        await this.campaigns.start(c.id);
        n += 1;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);

        this.logger.warn(
          `Scheduled campaign ${c.id} could not start: ${message}`,
        );
        await this.db()('mkt_campaigns')
          .withSchema(APP)
          .where({ id: c.id })
          .update({
            status: 'failed',
            pause_reason: message.slice(0, 300),
            updated_at: this.db().fn.now(),
          });
      }
    }

    return n;
  }

  /* outside the window every queued marketing message waits for it to open */
  private async deferMarketing(until: Date): Promise<void> {
    await this.db().raw(
      `UPDATE ${APP}.mkt_messages
          SET next_attempt_at = ?, defer_reason = 'outside_send_window', updated_at = now()
        WHERE status = 'queued' AND message_class = 'marketing'
          AND (next_attempt_at IS NULL OR next_attempt_at < ?)`,
      [until, until],
    );
  }

  private async completeFinished(): Promise<void> {
    await this.db().raw(
      `UPDATE ${APP}.mkt_campaigns c
          SET status = 'completed', completed_at = now(), updated_at = now(),
              actual_cost = (SELECT COALESCE(sum(cost_amount), 0)
                               FROM ${APP}.mkt_messages WHERE campaign_id = c.id)
        WHERE c.status = 'running'
          AND NOT EXISTS (SELECT 1 FROM ${APP}.mkt_messages m
                           WHERE m.campaign_id = c.id AND m.status IN ('queued','sending'))`,
    );
  }

  /* --------------------------------- batch --------------------------------- */

  private async claim(
    campaignId: string | null,
    limit: number,
  ): Promise<MessageRow[]> {
    const scope = campaignId
      ? 'campaign_id = ?'
      : 'campaign_id IS NULL AND automation_id IS NOT NULL';
    const bindings: (string | number)[] = campaignId
      ? [campaignId, limit]
      : [limit];
    const result: unknown = await this.db().raw(
      `UPDATE ${APP}.mkt_messages m
          SET status = 'sending', attempts = m.attempts + 1, updated_at = now()
        WHERE m.id IN (
          SELECT id FROM ${APP}.mkt_messages
           WHERE status = 'queued' AND ${scope}
             AND (next_attempt_at IS NULL OR next_attempt_at <= now())
           ORDER BY created_at, id
           LIMIT ? FOR UPDATE SKIP LOCKED)
        RETURNING m.*`,
      bindings,
    );

    return rowsOf<MessageRow>(result);
  }

  private async processBatch(
    ctx: CycleContext,
    campaignId: string | null,
    limit: number,
  ): Promise<number> {
    const batch = await this.claim(campaignId, limit);
    let done = 0;

    for (let i = 0; i < batch.length; i += 1) {
      let outcome: Outcome;

      try {
        outcome = await this.deliver(batch[i], ctx);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);

        this.logger.error(`Message ${batch[i].id} crashed: ${message}`);
        await this.retryOrFail(batch[i], 'INTERNAL_ERROR', message, true);
        outcome = 'final';
      }

      done += 1;

      if (outcome === 'stop') {
        /* give back what this batch still holds */
        const rest = batch.slice(i + 1).map((m) => m.id);

        if (rest.length > 0) await this.release(rest);

        break;
      }
    }

    return done;
  }

  private async release(ids: string[]): Promise<void> {
    await this.db()('mkt_messages')
      .withSchema(APP)
      .whereIn('id', ids)
      .update({
        status: 'queued',
        attempts: this.db().raw('GREATEST(attempts - 1, 0)'),
        updated_at: this.db().fn.now(),
      });
  }

  /* --------------------------------- one message --------------------------------- */

  private async template(ctx: CycleContext, id: string): Promise<TemplateRow> {
    const cached = ctx.templates.get(id);

    if (cached) return cached;

    const fresh = await this.templates.get(id);

    ctx.templates.set(id, fresh);

    return fresh;
  }

  private async setFinal(
    msg: MessageRow,
    status: string,
    errorCode: string | null = null,
    errorMessage: string | null = null,
  ): Promise<Outcome> {
    await this.db()('mkt_messages')
      .withSchema(APP)
      .where({ id: msg.id })
      .update({
        status,
        error_code: errorCode,
        error_message: errorMessage ? errorMessage.slice(0, 500) : null,
        failed_at: status === 'failed' ? this.db().fn.now() : null,
        updated_at: this.db().fn.now(),
      });
    await this.syncEnrollment(msg, status);

    return 'final';
  }

  private async syncEnrollment(msg: MessageRow, status: string): Promise<void> {
    if (!msg.enrollment_id) return;

    const sent = status === 'sent' || status === 'delivered';

    await this.db()('mkt_automation_enrollments')
      .withSchema(APP)
      .where({ id: msg.enrollment_id })
      .update({
        state: sent ? 'sent' : 'cancelled',
        reason: sent ? null : status,
      });
  }

  private async requeue(
    msg: MessageRow,
    at: Date | null,
    deferReason: string | null,
    keepAttempt = false,
  ): Promise<Outcome> {
    await this.db()('mkt_messages')
      .withSchema(APP)
      .where({ id: msg.id })
      .update({
        status: 'queued',
        attempts: keepAttempt ? msg.attempts : Math.max(msg.attempts - 1, 0),
        next_attempt_at: at,
        defer_reason: deferReason,
        updated_at: this.db().fn.now(),
      });

    return 'requeued';
  }

  private async retryOrFail(
    msg: MessageRow,
    code: string,
    message: string,
    retryable: boolean,
  ): Promise<Outcome> {
    if (retryable && msg.attempts < MAX_ATTEMPTS) {
      /* exponential backoff: 2, 4 minutes */
      const wait = 2 ** msg.attempts * 60_000;

      await this.db()('mkt_messages')
        .withSchema(APP)
        .where({ id: msg.id })
        .update({
          status: 'queued',
          next_attempt_at: new Date(Date.now() + wait),
          error_code: code,
          error_message: message.slice(0, 500),
          updated_at: this.db().fn.now(),
        });

      return 'requeued';
    }

    return this.setFinal(msg, 'failed', code, message);
  }

  private async pauseCampaign(
    campaignId: string | null,
    reason: string,
  ): Promise<void> {
    if (!campaignId) return;

    await this.db()('mkt_campaigns')
      .withSchema(APP)
      .where({ id: campaignId, status: 'running' })
      .update({
        status: 'paused',
        pause_reason: reason,
        updated_at: this.db().fn.now(),
      });
    this.logger.warn(`Campaign ${campaignId} paused: ${reason}`);
  }

  private async sentRecently(
    customerId: string,
    hours: number,
  ): Promise<number> {
    const result: unknown = await this.db().raw(
      `SELECT count(*)::int AS n FROM ${APP}.mkt_messages
        WHERE customer_id = ? AND message_class = 'marketing'
          AND status IN ('sent','delivered')
          AND sent_at > now() - make_interval(hours => ?)`,
      [customerId, hours],
    );

    return rowsOf<{ n: number }>(result)[0]?.n ?? 0;
  }

  private async deliver(msg: MessageRow, ctx: CycleContext): Promise<Outcome> {
    const customer = await this.db()('crm_customers')
      .withSchema(APP)
      .where({ id: msg.customer_id })
      .select<CustomerContact[]>(
        'id',
        'name',
        'phone',
        'email',
        'anonymized_at',
        'merged_into',
        'last_order_at',
      )
      .first();

    if (!customer || customer.anonymized_at || customer.merged_into) {
      return this.setFinal(msg, 'cancelled', 'CUSTOMER_UNAVAILABLE', null);
    }

    /* the campaign may have been paused or cancelled after the claim */
    if (msg.campaign_id) {
      const state = await this.db()('mkt_campaigns')
        .withSchema(APP)
        .where({ id: msg.campaign_id })
        .select<{ status: string }[]>('status')
        .first();

      if (state?.status !== 'running') {
        return state?.status === 'cancelled'
          ? this.setFinal(msg, 'cancelled', 'CAMPAIGN_CANCELLED', null)
          : this.requeue(msg, null, null);
      }
    }

    let automation: AutomationRow | null = null;

    if (msg.automation_id) {
      automation = await this.automationOf(ctx, msg.automation_id);

      if (automation.status !== 'active') {
        return this.requeue(
          msg,
          new Date(Date.now() + 15 * 60_000),
          'automation_inactive',
        );
      }

      /* exit condition: a lapsed customer who came back needs no nudge */
      if (automation.trigger_type === 'lapsed' && customer.last_order_at) {
        const enrolled = await this.db()('mkt_automation_enrollments')
          .withSchema(APP)
          .where({ id: msg.enrollment_id })
          .select<{ enrolled_at: Date }[]>('enrolled_at')
          .first();

        if (
          enrolled &&
          new Date(customer.last_order_at).getTime() >
            new Date(enrolled.enrolled_at).getTime()
        ) {
          return this.setFinal(msg, 'cancelled_exit_condition');
        }
      }
    }

    const template = await this.template(ctx, msg.template_id);
    const marketing = msg.message_class === 'marketing';
    let channel: MessageChannel = msg.channel;
    let switchedFrom: MessageChannel | null = msg.switched_from_channel;

    if (marketing) {
      /* BR-MKT-03/05: consent and block list are checked now, not at build time */
      let hasConsent = await this.consents.hasConsent(customer.id, channel);

      if (!hasConsent && msg.fallback_channel && switchedFrom === null) {
        if (await this.consents.hasConsent(customer.id, msg.fallback_channel)) {
          switchedFrom = channel;
          channel = msg.fallback_channel;
          hasConsent = true;
        }
      }

      if (!hasConsent) return this.setFinal(msg, 'suppressed_no_consent');

      if (await this.suppressions.isSuppressed(customer.id, channel)) {
        return this.setFinal(msg, 'suppressed_blocklist');
      }

      if (ctx.settings.freq_cap_count > 0) {
        const recent = await this.sentRecently(
          customer.id,
          ctx.settings.freq_cap_hours,
        );

        if (recent >= ctx.settings.freq_cap_count) {
          return this.setFinal(msg, 'suppressed_frequency_cap');
        }
      }

      /* quiet hours (a safety net: the cycle already defers the whole queue) */
      const open = await this.settings.nextOpen(new Date(), ctx.settings);

      if (open !== null) return this.requeue(msg, open, 'outside_send_window');
    }

    const destination = destinationFor(channel, customer);

    if (destination === null) return this.setFinal(msg, 'invalid_destination');

    /* provider */
    const provider = await this.providers.activeFor(channel);
    const impl = provider
      ? this.registry.get(provider.provider_code)
      : undefined;

    if (!provider || !impl) {
      await this.pauseCampaign(msg.campaign_id, 'no_active_provider');
      await this.requeue(
        msg,
        new Date(Date.now() + 15 * 60_000),
        'no_active_provider',
      );

      return 'stop';
    }

    /* render */
    const unit = this.settings.unitCost(ctx.settings, channel);
    const token = marketing
      ? await this.consents.createUnsubscribeToken(
          customer.id,
          msg.id,
          msg.campaign_id,
          channel,
        )
      : '';
    const label = automation
      ? OCCASION_LABELS[automation.trigger_type]
      : undefined;
    const vars = buildVars({
      customerName: customer.name,
      restaurantName: ctx.restaurantName,
      couponCode: msg.coupon_code,
      unsubscribeUrl: token
        ? fillTemplateUrl(ctx.settings.unsubscribe_url_template, token)
        : '',
      linkUrl: msg.link_url
        ? fillTemplateUrl(ctx.settings.click_url_template, msg.tracking_token)
        : '',
      occasionLabel: label ? label[msg.locale] : '',
    });
    const rendered = this.templates.render(template, msg.locale, vars);
    const { segments, cost } = messageCost(unit, channel, rendered.body);

    /* budget and credit: stop the whole campaign, never send beyond the cap */
    const left = await this.budgets.remaining(channel);

    if (left !== null && new Decimal(cost).gt(left)) {
      if (msg.campaign_id) {
        await this.pauseCampaign(msg.campaign_id, 'stopped_budget_cap');
        await this.requeue(msg, null, 'budget_cap');

        return 'stop';
      }

      return this.requeue(
        msg,
        new Date(Date.now() + 60 * 60_000),
        'budget_cap',
      );
    }

    if (
      provider.credit_balance !== null &&
      new Decimal(cost).gt(provider.credit_balance)
    ) {
      await this.pauseCampaign(msg.campaign_id, 'insufficient_credit');
      await this.requeue(
        msg,
        new Date(Date.now() + 60 * 60_000),
        'insufficient_credit',
      );

      return 'stop';
    }

    let result: ProviderSendResult;

    try {
      result = await impl.send({
        messageId: msg.id,
        channel,
        destination,
        customerId: customer.id,
        senderId: provider.sender_id,
        subject: rendered.subject,
        body: rendered.body,
        segments,
        config: provider.config,
        credentials: this.providers.credentialsOf(provider),
      });
    } catch (error) {
      result = {
        ok: false,
        retryable: true,
        errorCode: 'PROVIDER_EXCEPTION',
        errorMessage: error instanceof Error ? error.message : String(error),
      };
    }

    if (result.ok) {
      const delivered = result.status === 'delivered';

      await this.db().transaction(async (trx) => {
        await trx('mkt_messages')
          .withSchema(APP)
          .where({ id: msg.id })
          .update({
            status: delivered ? 'delivered' : 'sent',
            channel,
            switched_from_channel: switchedFrom,
            destination,
            rendered_subject: rendered.subject,
            rendered_body: rendered.body,
            segments_count: segments,
            cost_amount: cost,
            provider_code: provider.provider_code,
            provider_message_id: result.providerMessageId ?? null,
            sent_at: trx.fn.now(),
            delivered_at: delivered ? trx.fn.now() : null,
            error_code: null,
            error_message: null,
            next_attempt_at: null,
            defer_reason: null,
            updated_at: trx.fn.now(),
          });

        if (provider.credit_balance !== null) {
          await trx.raw(
            `UPDATE ${APP}.mkt_provider_configs
                SET credit_balance = GREATEST(credit_balance - ?, 0)
              WHERE id = ?`,
            [cost, provider.id],
          );
        }

        if (msg.campaign_id) {
          await trx.raw(
            `UPDATE ${APP}.mkt_campaigns SET actual_cost = actual_cost + ? WHERE id = ?`,
            [cost, msg.campaign_id],
          );
        }
      });
      await this.syncEnrollment(msg, 'sent');

      return 'sent';
    }

    if (result.authError) {
      await this.pauseCampaign(msg.campaign_id, 'provider_auth_error');
      await this.requeue(
        msg,
        new Date(Date.now() + 15 * 60_000),
        'provider_auth_error',
      );

      return 'stop';
    }

    if (result.errorCode === 'invalid_number') {
      return this.setFinal(
        msg,
        'invalid_destination',
        result.errorCode,
        result.errorMessage ?? null,
      );
    }

    return this.retryOrFail(
      msg,
      result.errorCode ?? 'PROVIDER_ERROR',
      result.errorMessage ?? 'The provider refused the message.',
      result.retryable === true,
    );
  }

  private async automationOf(
    ctx: CycleContext,
    id: string,
  ): Promise<AutomationRow> {
    const cached = ctx.automations.get(id);

    if (cached) return cached;

    const row = await this.db()('mkt_automations')
      .withSchema(APP)
      .where({ id })
      .select<AutomationRow[]>('*')
      .first();

    if (!row) throw new Error(`Automation ${id} is missing`);

    ctx.automations.set(id, row);

    return row;
  }
}
