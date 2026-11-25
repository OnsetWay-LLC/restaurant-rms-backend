import {
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { DatabaseService } from '../../../database/database.service';
import { RestaurantService } from '../../organization/restaurant/restaurant.service';
import {
  daysUntilOccasion,
  destinationFor,
} from '../audience/audience.service';
import type { AutomationRow, Page } from '../common/mkt-types';
import { randomToken, rowsOf, zonedParts } from '../common/mkt-util';
import { consentActiveSql } from '../consents/consents.service';
import type {
  CreateAutomationDto,
  ListEnrollmentsQueryDto,
  UpdateAutomationDto,
} from '../dto/marketing.dto';
import { APP } from '../marketing.constants';
import type { MessageChannel } from '../marketing.constants';
import { notSuppressedSql } from '../suppressions/suppressions.service';
import { TemplatesService } from '../templates/templates.service';

export interface Candidate {
  customer_id: string;
  trigger_key: string;
}

export interface CustomerFlags {
  id: string;
  phone: string | null;
  email: string | null;
  consent_primary: boolean;
  clear_primary: boolean;
  consent_fallback: boolean;
  clear_fallback: boolean;
}

/*
 * FR-MKT-006 — occasion-triggered automations. Triggers: birthday and
 * anniversary (N days before), first_order, lapsed (no visit for N days).
 * Each customer enters an automation at most once per trigger_key (the year
 * for occasions) and not again within cooldown_days. Customers without
 * consent, on the block list, or without a destination are excluded BEFORE
 * scheduling and recorded as "skipped".
 */
@Injectable()
export class AutomationsService {
  private readonly logger = new Logger(AutomationsService.name);

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly templates: TemplatesService,
    private readonly restaurant: RestaurantService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ authoring ------------------------------ */

  async get(id: string): Promise<AutomationRow> {
    const row = await this.db()('mkt_automations')
      .withSchema(APP)
      .where({ id })
      .select<AutomationRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'MKT_AUTOMATION_NOT_FOUND',
        message: 'Automation was not found.',
      });
    }

    return row;
  }

  async list() {
    const items = await this.db()('mkt_automations')
      .withSchema(APP)
      .select<AutomationRow[]>('*')
      .orderBy('created_at', 'desc');

    return { items };
  }

  private async checkTemplate(
    templateId: string,
    channel: MessageChannel,
  ): Promise<void> {
    const t = await this.templates.get(templateId);

    if (!t.is_active || t.channel !== channel) {
      throw new UnprocessableEntityException({
        code: 'MKT_TEMPLATE_CHANNEL_MISMATCH',
        message:
          'The template must be active and belong to the automation channel.',
      });
    }

    if (!this.templates.hasOptOut(t)) {
      throw new UnprocessableEntityException({
        code: 'MISSING_OPT_OUT',
        message:
          'A marketing message must contain {{unsubscribe_url}} in every language body.',
      });
    }
  }

  private checkConfig(type: string, config: Record<string, unknown>): void {
    if (type === 'lapsed' && typeof config.inactive_days !== 'number') {
      throw new UnprocessableEntityException({
        code: 'MKT_TRIGGER_CONFIG_INVALID',
        message:
          'trigger_config.inactive_days is required for the lapsed trigger.',
      });
    }
  }

  async create(
    dto: CreateAutomationDto,
    user: AuthenticatedUserContext,
  ): Promise<AutomationRow> {
    const config: Record<string, unknown> = { ...dto.trigger_config };

    this.checkConfig(dto.trigger_type, config);

    if (dto.fallback_channel === dto.channel) {
      throw new UnprocessableEntityException({
        code: 'MKT_FALLBACK_SAME_CHANNEL',
        message: 'The fallback channel must differ from the main channel.',
      });
    }

    await this.checkTemplate(dto.template_id, dto.channel);

    const [row] = await this.db()('mkt_automations')
      .withSchema(APP)
      .insert({
        name: dto.name,
        trigger_type: dto.trigger_type,
        trigger_config: JSON.stringify(config),
        channel: dto.channel,
        fallback_channel: dto.fallback_channel ?? null,
        template_id: dto.template_id,
        locale: dto.locale ?? 'ar',
        delay_minutes: dto.delay_minutes ?? 0,
        cooldown_days: dto.cooldown_days ?? 30,
        coupon_code: dto.coupon_code ?? null,
        link_url: dto.link_url ?? null,
        created_by: user.claims.sub,
      })
      .returning<AutomationRow[]>('*');

    return row;
  }

  async update(
    id: string,
    dto: UpdateAutomationDto,
    user: AuthenticatedUserContext,
  ): Promise<AutomationRow> {
    const before = await this.get(id);
    const patch: Record<string, unknown> = {
      updated_at: this.db().fn.now(),
      updated_by: user.claims.sub,
    };

    if (dto.trigger_config !== undefined) {
      const config: Record<string, unknown> = { ...dto.trigger_config };

      this.checkConfig(before.trigger_type, config);
      patch.trigger_config = JSON.stringify(config);
    }

    if (dto.template_id !== undefined) {
      await this.checkTemplate(dto.template_id, before.channel);
      patch.template_id = dto.template_id;
    }

    if (dto.fallback_channel !== undefined) {
      if (dto.fallback_channel === before.channel) {
        throw new UnprocessableEntityException({
          code: 'MKT_FALLBACK_SAME_CHANNEL',
          message: 'The fallback channel must differ from the main channel.',
        });
      }

      patch.fallback_channel = dto.fallback_channel;
    }

    if (dto.name !== undefined) patch.name = dto.name;
    if (dto.locale !== undefined) patch.locale = dto.locale;
    if (dto.delay_minutes !== undefined)
      patch.delay_minutes = dto.delay_minutes;
    if (dto.cooldown_days !== undefined)
      patch.cooldown_days = dto.cooldown_days;
    if (dto.coupon_code !== undefined) patch.coupon_code = dto.coupon_code;
    if (dto.link_url !== undefined) patch.link_url = dto.link_url;

    await this.db()('mkt_automations')
      .withSchema(APP)
      .where({ id })
      .update(patch);

    return this.get(id);
  }

  async setActive(
    id: string,
    active: boolean,
    user: AuthenticatedUserContext,
  ): Promise<AutomationRow> {
    const a = await this.get(id);

    if (active) {
      await this.checkTemplate(a.template_id, a.channel);
    }

    await this.db()('mkt_automations')
      .withSchema(APP)
      .where({ id })
      .update({
        status: active ? 'active' : 'paused',
        updated_at: this.db().fn.now(),
        updated_by: user.claims.sub,
      });

    return this.get(id);
  }

  async enrollments(
    id: string,
    query: ListEnrollmentsQueryDto,
  ): Promise<Page<Record<string, unknown>>> {
    await this.get(id);

    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const base = (): Knex.QueryBuilder => {
      const q = this.db()('mkt_automation_enrollments as e')
        .withSchema(APP)
        .where('e.automation_id', id);

      if (query.state) q.where('e.state', query.state);

      return q;
    };
    const [{ count }] =
      await base().count<{ count: string }[]>('e.id as count');
    const items = await base()
      .join('crm_customers as c', 'c.id', 'e.customer_id')
      .select<Record<string, unknown>[]>(
        'e.id',
        'e.customer_id',
        'c.name as customer_name',
        'e.trigger_key',
        'e.state',
        'e.reason',
        'e.enrolled_at',
        'e.scheduled_at',
        'e.message_id',
      )
      .orderBy('e.enrolled_at', 'desc')
      .limit(limit)
      .offset((page - 1) * limit);

    return { items, total: Number(count), page, limit };
  }

  /* ------------------------------ candidates ------------------------------ */

  private async candidates(a: AutomationRow): Promise<Candidate[]> {
    const tz = (await this.restaurant.getProfile()).timezone;
    const p = zonedParts(new Date(), tz);
    const today = { y: p.y, m: p.m, d: p.d };
    const config = a.trigger_config;

    if (a.trigger_type === 'birthday' || a.trigger_type === 'anniversary') {
      const daysBefore =
        typeof config.days_before === 'number' ? config.days_before : 0;
      const dates: { customer_id: string; month: number; day: number }[] = [];
      const occ = await this.db()('crm_customer_occasions as o')
        .withSchema(APP)
        .join('crm_customers as c', 'c.id', 'o.customer_id')
        .where('o.occasion_type', a.trigger_type)
        .whereNull('c.anonymized_at')
        .whereNull('c.merged_into')
        .select<{ customer_id: string; month: number; day: number }[]>(
          'o.customer_id',
          'o.month',
          'o.day',
        );

      dates.push(...occ);

      /* the birthday trigger also reads the date of birth on the customer file */
      if (a.trigger_type === 'birthday') {
        const dobs: unknown = await this.db().raw(
          `SELECT id AS customer_id, extract(month FROM dob)::int AS month,
                  extract(day FROM dob)::int AS day
             FROM ${APP}.crm_customers
            WHERE dob IS NOT NULL AND anonymized_at IS NULL AND merged_into IS NULL`,
        );

        dates.push(
          ...rowsOf<{ customer_id: string; month: number; day: number }>(dobs),
        );
      }

      const out = new Map<string, Candidate>();

      for (const d of dates) {
        if (daysUntilOccasion(d.month, d.day, today) !== daysBefore) continue;

        /* the year of the occasion date itself (it may fall in next year) */
        const target = new Date(
          Date.UTC(today.y, today.m - 1, today.d + daysBefore),
        );

        out.set(d.customer_id, {
          customer_id: d.customer_id,
          trigger_key: `${target.getUTCFullYear()}`,
        });
      }

      return [...out.values()];
    }

    if (a.trigger_type === 'first_order') {
      const rows: unknown = await this.db().raw(
        `SELECT id AS customer_id FROM ${APP}.crm_customers
          WHERE first_order_at IS NOT NULL
            AND first_order_at > now() - interval '24 hours'
            AND anonymized_at IS NULL AND merged_into IS NULL`,
      );

      return rowsOf<{ customer_id: string }>(rows).map((r) => ({
        customer_id: r.customer_id,
        trigger_key: 'first_order',
      }));
    }

    /* lapsed */
    const inactive =
      typeof config.inactive_days === 'number' ? config.inactive_days : 90;
    const rows: unknown = await this.db().raw(
      `SELECT id AS customer_id, to_char(last_order_at AT TIME ZONE ?, 'YYYY-MM-DD') AS last_day
         FROM ${APP}.crm_customers
        WHERE last_order_at IS NOT NULL
          AND last_order_at < now() - make_interval(days => ?)
          AND anonymized_at IS NULL AND merged_into IS NULL`,
      [tz, inactive],
    );

    return rowsOf<{ customer_id: string; last_day: string }>(rows).map((r) => ({
      customer_id: r.customer_id,
      trigger_key: `lapsed:${r.last_day}`,
    }));
  }

  private async flags(
    ids: string[],
    channel: MessageChannel,
    fallback: MessageChannel | null,
  ): Promise<Map<string, CustomerFlags>> {
    const out = new Map<string, CustomerFlags>();

    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      const fb = fallback ?? channel;
      const result: unknown = await this.db().raw(
        `SELECT c.id, c.phone, c.email,
                ${consentActiveSql('c')} AS consent_primary,
                ${notSuppressedSql('c')} AS clear_primary,
                ${consentActiveSql('c')} AS consent_fallback,
                ${notSuppressedSql('c')} AS clear_fallback
           FROM ${APP}.crm_customers c
          WHERE c.id = ANY(?::uuid[])`,
        [channel, channel, fb, fb, `{${chunk.join(',')}}`],
      );

      for (const r of rowsOf<CustomerFlags>(result)) out.set(r.id, r);
    }

    return out;
  }

  /*
   * One evaluation pass. dryRun only counts (simulate); otherwise it
   * enrolls the new customers and queues their messages.
   */
  async evaluate(
    a: AutomationRow,
    dryRun: boolean,
  ): Promise<{
    candidates: number;
    would_enroll: number;
    enrolled: number;
    skipped: Record<string, number>;
  }> {
    const cands = await this.candidates(a);
    const flags = await this.flags(
      cands.map((c) => c.customer_id),
      a.channel,
      a.fallback_channel,
    );
    const skipped: Record<string, number> = {};
    let wouldEnroll = 0;
    let enrolled = 0;

    for (const c of cands) {
      const dup = await this.db()('mkt_automation_enrollments')
        .withSchema(APP)
        .where({
          automation_id: a.id,
          customer_id: c.customer_id,
          trigger_key: c.trigger_key,
        })
        .select<{ id: string }[]>('id')
        .first();

      if (dup) continue;

      const f = flags.get(c.customer_id);
      let reason: string | null = null;
      let channel: MessageChannel = a.channel;
      let switchedFrom: MessageChannel | null = null;
      let destination: string | null = null;

      if (!f) {
        reason = 'customer_unavailable';
      } else {
        const primaryDest = destinationFor(a.channel, f);
        const fbDest = a.fallback_channel
          ? destinationFor(a.fallback_channel, f)
          : null;

        if (f.consent_primary && f.clear_primary && primaryDest) {
          destination = primaryDest;
        } else if (
          a.fallback_channel &&
          f.consent_fallback &&
          f.clear_fallback &&
          fbDest
        ) {
          channel = a.fallback_channel;
          switchedFrom = a.channel;
          destination = fbDest;
        } else if (!f.clear_primary) {
          reason = 'suppressed_blocklist';
        } else if (!f.consent_primary) {
          reason = 'suppressed_no_consent';
        } else {
          reason = 'invalid_destination';
        }
      }

      if (!reason && a.cooldown_days > 0) {
        const recent = await this.db()('mkt_automation_enrollments')
          .withSchema(APP)
          .where({ automation_id: a.id, customer_id: c.customer_id })
          .whereNot('state', 'skipped')
          .where(
            'enrolled_at',
            '>',
            new Date(Date.now() - a.cooldown_days * 86_400_000),
          )
          .select<{ id: string }[]>('id')
          .first();

        if (recent) reason = 'cooldown_active';
      }

      if (reason) {
        skipped[reason] = (skipped[reason] ?? 0) + 1;

        if (!dryRun) {
          await this.db()('mkt_automation_enrollments')
            .withSchema(APP)
            .insert({
              automation_id: a.id,
              customer_id: c.customer_id,
              trigger_key: c.trigger_key,
              state: 'skipped',
              reason,
              scheduled_at: this.db().fn.now(),
            })
            .onConflict(['automation_id', 'customer_id', 'trigger_key'])
            .ignore();
        }

        continue;
      }

      wouldEnroll += 1;

      if (dryRun) continue;

      const at = new Date(Date.now() + a.delay_minutes * 60_000);

      await this.db().transaction(async (trx) => {
        const [enr] = await trx('mkt_automation_enrollments')
          .withSchema(APP)
          .insert({
            automation_id: a.id,
            customer_id: c.customer_id,
            trigger_key: c.trigger_key,
            state: 'scheduled',
            scheduled_at: at,
          })
          .onConflict(['automation_id', 'customer_id', 'trigger_key'])
          .ignore()
          .returning<{ id: string }[]>('id');

        if (!enr) return;

        const template = await this.templates.get(a.template_id);
        const [msg] = await trx('mkt_messages')
          .withSchema(APP)
          .insert({
            automation_id: a.id,
            enrollment_id: enr.id,
            customer_id: c.customer_id,
            template_id: a.template_id,
            locale: a.locale,
            channel,
            fallback_channel: switchedFrom ? null : a.fallback_channel,
            switched_from_channel: switchedFrom,
            message_class: template.message_class,
            idempotency_key: `a:${a.id}:${c.customer_id}:${c.trigger_key}`,
            status: 'queued',
            destination,
            coupon_code: a.coupon_code,
            link_url: a.link_url,
            tracking_token: randomToken(16),
            next_attempt_at: at,
          })
          .returning<{ id: string }[]>('id');

        await trx('mkt_automation_enrollments')
          .withSchema(APP)
          .where({ id: enr.id })
          .update({ message_id: msg.id });
        enrolled += 1;
      });
    }

    return {
      candidates: cands.length,
      would_enroll: wouldEnroll,
      enrolled,
      skipped,
    };
  }

  async simulate(id: string) {
    const a = await this.get(id);
    const r = await this.evaluate(a, true);

    return {
      wouldEnrollCount: r.would_enroll,
      candidates: r.candidates,
      skipped: r.skipped,
    };
  }

  /* the 15-minute job */
  async evaluateAllActive(): Promise<number> {
    const active = await this.db()('mkt_automations')
      .withSchema(APP)
      .where({ status: 'active' })
      .select<AutomationRow[]>('*');
    let total = 0;

    for (const a of active) {
      try {
        const r = await this.evaluate(a, false);

        total += r.enrolled;
        await this.db()('mkt_automations')
          .withSchema(APP)
          .where({ id: a.id })
          .update({ last_evaluated_at: this.db().fn.now() });
      } catch (error) {
        this.logger.error(`Automation ${a.id} failed: ${String(error)}`);
      }
    }

    return total;
  }
}
