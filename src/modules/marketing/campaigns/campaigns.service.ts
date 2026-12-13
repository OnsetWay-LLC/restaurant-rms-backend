import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';

import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { DatabaseService } from '../../../database/database.service';
import { RestaurantService } from '../../organization/restaurant/restaurant.service';
import { AudienceService } from '../audience/audience.service';
import type {
  AudienceCandidate,
  AudienceConfig,
  AudienceResult,
} from '../audience/audience.service';
import type {
  CampaignRow,
  MessageRow,
  Page,
  TemplateRow,
} from '../common/mkt-types';
import {
  bucketOf,
  buildVars,
  fillTemplateUrl,
  isE164,
  isEmail,
  messageCost,
  randomToken,
  rowsOf,
} from '../common/mkt-util';
import type {
  CreateCampaignDto,
  ListCampaignsQueryDto,
  ListMessagesQueryDto,
  ScheduleCampaignDto,
  UpdateCampaignDto,
} from '../dto/marketing.dto';
import { APP } from '../marketing.constants';
import { ProviderConfigsService } from '../providers/provider-configs.service';
import { MessageProviderRegistry } from '../providers/provider-registry.service';
import { MktSettingsService } from '../settings/settings.service';
import { TemplatesService } from '../templates/templates.service';

import { BudgetsService } from './budgets.service';

const PG_UNIQUE_VIOLATION = '23505';

export interface LaunchPreview {
  campaign_id: string;
  total_audience: number;
  recipient_count: number;
  control_count: number;
  excluded_breakdown: Record<string, number>;
  estimated_cost: string;
  currency: string;
  opt_out_present: boolean;
  provider: {
    code: string | null;
    credit_balance: string | null;
    sufficient: boolean;
  };
  budget_remaining: string | null;
  outside_send_window: boolean;
  next_window_open_at: Date | null;
}

/*
 * FR-MKT-002/003/004/005 — campaign lifecycle:
 * draft -> scheduled -> running -> completed | cancelled | failed, with
 * paused (manual, provider error, budget cap) in between.
 * Launch builds one mkt_messages row per recipient; the sender (dispatcher)
 * delivers them later, re-checking consent and suppression for each one.
 */
@Injectable()
export class CampaignsService {
  private readonly logger = new Logger(CampaignsService.name);

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly audience: AudienceService,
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

  /* ------------------------------ queries ------------------------------ */

  async get(id: string): Promise<CampaignRow> {
    const row = await this.db()('mkt_campaigns')
      .withSchema(APP)
      .where({ id })
      .select<CampaignRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'MKT_CAMPAIGN_NOT_FOUND',
        message: 'Campaign was not found.',
      });
    }

    return row;
  }

  async list(query: ListCampaignsQueryDto): Promise<Page<CampaignRow>> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const base = (): Knex.QueryBuilder => {
      const q = this.db()('mkt_campaigns').withSchema(APP);

      if (query.status) q.where({ status: query.status });
      if (query.channel) q.where({ channel: query.channel });
      if (query.q) q.whereILike('name', `%${query.q}%`);

      return q;
    };
    const [{ count }] = await base().count<{ count: string }[]>('id as count');
    const items = await base()
      .select<CampaignRow[]>('*')
      .orderBy('created_at', 'desc')
      .limit(limit)
      .offset((page - 1) * limit);

    return { items, total: Number(count), page, limit };
  }

  async messages(
    id: string,
    query: ListMessagesQueryDto,
  ): Promise<Page<MessageRow>> {
    await this.get(id);

    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const base = (): Knex.QueryBuilder => {
      const q = this.db()('mkt_messages')
        .withSchema(APP)
        .where({ campaign_id: id });

      if (query.status) q.where({ status: query.status });
      if (query.customer_id) q.where({ customer_id: query.customer_id });

      return q;
    };
    const [{ count }] = await base().count<{ count: string }[]>('id as count');
    const items = await base()
      .select<MessageRow[]>('*')
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .limit(limit)
      .offset((page - 1) * limit);

    return { items, total: Number(count), page, limit };
  }

  /* ------------------------------ authoring ------------------------------ */

  private async loadTemplate(
    id: string,
    channel: string,
  ): Promise<TemplateRow> {
    const template = await this.templates.get(id);

    if (!template.is_active) {
      throw new UnprocessableEntityException({
        code: 'MKT_TEMPLATE_INACTIVE',
        message: 'The template is not active.',
      });
    }

    if (template.channel !== channel) {
      throw new UnprocessableEntityException({
        code: 'MKT_TEMPLATE_CHANNEL_MISMATCH',
        message: 'The template belongs to a different channel.',
      });
    }

    return template;
  }

  private checkAudience(type: string, config: AudienceConfig): void {
    if (type === 'segment' && !config.segment_id) {
      throw new UnprocessableEntityException({
        code: 'MKT_AUDIENCE_INVALID',
        message:
          'audience_config.segment_id is required for a segment audience.',
      });
    }

    if (type === 'filter' && !config.rules) {
      throw new UnprocessableEntityException({
        code: 'MKT_AUDIENCE_INVALID',
        message: 'audience_config.rules is required for a filter audience.',
      });
    }

    if (type === 'occasion' && !config.occasion_type) {
      throw new UnprocessableEntityException({
        code: 'MKT_AUDIENCE_INVALID',
        message:
          'audience_config.occasion_type is required for an occasion audience.',
      });
    }
  }

  private assertFuture(iso: string | undefined): Date | null {
    if (!iso) return null;

    const at = new Date(iso);

    if (at.getTime() < Date.now() - 60_000) {
      throw new UnprocessableEntityException({
        code: 'MKT_SCHEDULE_IN_PAST',
        message: 'The scheduled time is in the past.',
      });
    }

    return at;
  }

  async create(
    dto: CreateCampaignDto,
    user: AuthenticatedUserContext,
  ): Promise<CampaignRow> {
    await this.loadTemplate(dto.template_id, dto.channel);

    const config: AudienceConfig = { ...dto.audience_config };

    this.checkAudience(dto.audience_type, config);

    const scheduledAt = this.assertFuture(dto.scheduled_at);
    const [row] = await this.db()('mkt_campaigns')
      .withSchema(APP)
      .insert({
        name: dto.name,
        channel: dto.channel,
        fallback_channel: dto.fallback_channel ?? null,
        audience_type: dto.audience_type,
        audience_config: JSON.stringify(config),
        template_id: dto.template_id,
        locale: dto.locale ?? 'ar',
        scheduled_at: scheduledAt,
        throttle_per_minute: dto.throttle_per_minute ?? null,
        send_window_policy: dto.send_window_policy ?? 'defer',
        coupon_code: dto.coupon_code ?? null,
        link_url: dto.link_url ?? null,
        control_group_pct: dto.control_group_pct ?? 0,
        attribution_window_days: dto.attribution_window_days ?? null,
        budget_limit: dto.budget_limit ?? null,
        created_by: user.claims.sub,
      })
      .returning<CampaignRow[]>('*');

    return row;
  }

  async update(
    id: string,
    dto: UpdateCampaignDto,
    user: AuthenticatedUserContext,
  ): Promise<CampaignRow> {
    const before = await this.get(id);

    if (before.status !== 'draft') {
      throw new ConflictException({
        code: 'MKT_CAMPAIGN_NOT_EDITABLE',
        message: 'Only a draft campaign can be edited.',
      });
    }

    if (
      dto.fallback_channel !== undefined &&
      dto.fallback_channel === before.channel
    ) {
      throw new UnprocessableEntityException({
        code: 'MKT_FALLBACK_SAME_CHANNEL',
        message: 'The fallback channel must differ from the main channel.',
      });
    }

    const patch: Record<string, unknown> = {
      updated_at: this.db().fn.now(),
      updated_by: user.claims.sub,
    };

    if (dto.template_id !== undefined) {
      await this.loadTemplate(dto.template_id, before.channel);
      patch.template_id = dto.template_id;
    }

    if (dto.audience_config !== undefined) {
      const config: AudienceConfig = { ...dto.audience_config };

      this.checkAudience(before.audience_type, config);
      patch.audience_config = JSON.stringify(config);
    }

    if (dto.scheduled_at !== undefined)
      patch.scheduled_at = this.assertFuture(dto.scheduled_at);
    if (dto.name !== undefined) patch.name = dto.name;
    if (dto.fallback_channel !== undefined)
      patch.fallback_channel = dto.fallback_channel;
    if (dto.locale !== undefined) patch.locale = dto.locale;
    if (dto.throttle_per_minute !== undefined)
      patch.throttle_per_minute = dto.throttle_per_minute;
    if (dto.send_window_policy !== undefined)
      patch.send_window_policy = dto.send_window_policy;
    if (dto.coupon_code !== undefined) patch.coupon_code = dto.coupon_code;
    if (dto.link_url !== undefined) patch.link_url = dto.link_url;
    if (dto.control_group_pct !== undefined)
      patch.control_group_pct = dto.control_group_pct;
    if (dto.attribution_window_days !== undefined) {
      patch.attribution_window_days = dto.attribution_window_days;
    }
    if (dto.budget_limit !== undefined) patch.budget_limit = dto.budget_limit;

    await this.db()('mkt_campaigns')
      .withSchema(APP)
      .where({ id })
      .update(patch);

    return this.get(id);
  }

  /*
   * B23: a second person approves a draft campaign before it is scheduled.
   * Schedule and launch are refused until a campaign is approved.
   * The approver cannot be the person who created the campaign.
   */
  async approve(id: string, userId: string) {
    const campaign = await this.get(id);

    if (campaign.created_by === userId) {
      throw new UnprocessableEntityException({
        code: 'MKT_APPROVER_SAME_AS_CREATOR',
        message: 'The campaign must be approved by someone else.',
      });
    }

    await this.db()('mkt_campaigns')
      .withSchema(APP)
      .where({ id })
      .update({ approved_by: userId, approved_at: new Date() });

    return this.get(id);
  }

  async remove(id: string): Promise<void> {
    const c = await this.get(id);

    if (c.status !== 'draft') {
      throw new ConflictException({
        code: 'MKT_CAMPAIGN_NOT_EDITABLE',
        message: 'Only a draft campaign can be deleted. Cancel it instead.',
      });
    }

    await this.db()('mkt_campaigns').withSchema(APP).where({ id }).delete();
  }

  /* ------------------------------ preview ------------------------------ */

  private async estimate(
    campaign: CampaignRow,
    template: TemplateRow,
    audience: AudienceResult,
  ): Promise<{ cost: Decimal; control: Set<string> }> {
    const s = await this.settings.get();
    const restaurantName = (await this.restaurant.getProfile()).name;
    const control = new Set<string>();
    let cost = new Decimal(0);
    const sampleToken = 'x'.repeat(32);

    for (const r of audience.eligible) {
      if (
        campaign.control_group_pct > 0 &&
        bucketOf(campaign.id, r.id) < campaign.control_group_pct
      ) {
        control.add(r.id);
        continue;
      }

      const vars = buildVars({
        customerName: r.name,
        restaurantName,
        couponCode: campaign.coupon_code,
        unsubscribeUrl: fillTemplateUrl(
          s.unsubscribe_url_template,
          sampleToken,
        ),
        linkUrl: campaign.link_url
          ? fillTemplateUrl(s.click_url_template, sampleToken)
          : '',
        occasionLabel: '',
      });
      const rendered = this.templates.render(template, campaign.locale, vars);
      const unit = this.settings.unitCost(s, r.channel);

      cost = cost.plus(messageCost(unit, r.channel, rendered.body).cost);
    }

    return { cost, control };
  }

  private async resolveAudience(
    campaign: CampaignRow,
  ): Promise<AudienceResult> {
    return this.audience.resolve(
      campaign.audience_type,
      campaign.audience_config,
      campaign.channel,
      campaign.fallback_channel,
    );
  }

  async preview(id: string): Promise<LaunchPreview> {
    const campaign = await this.get(id);
    const template = await this.templates.get(campaign.template_id);
    const audience = await this.resolveAudience(campaign);
    const { cost, control } = await this.estimate(campaign, template, audience);
    const provider = await this.providers.activeFor(campaign.channel);
    const credit = provider?.credit_balance ?? null;
    const next = await this.settings.nextOpen(new Date());
    const excluded = { ...audience.breakdown };

    delete excluded.eligible;

    return {
      campaign_id: id,
      total_audience: audience.total,
      recipient_count: audience.eligible.length - control.size,
      control_count: control.size,
      excluded_breakdown: excluded,
      estimated_cost: cost.toFixed(4),
      currency: (await this.restaurant.getProfile()).currency_code,
      opt_out_present: this.templates.hasOptOut(template),
      provider: {
        code: provider?.provider_code ?? null,
        credit_balance: credit,
        sufficient: credit === null || cost.lte(credit),
      },
      budget_remaining:
        (await this.budgets.remaining(campaign.channel))?.toFixed(4) ?? null,
      outside_send_window: next !== null,
      next_window_open_at: next,
    };
  }

  /*
   * B23: sends ONE test message of the campaign's template to an address the
   * user types. It goes through the active provider, is not stored as a
   * campaign message, costs no budget, and skips consent and suppression.
   */
  async sendTest(id: string, to: string, locale: 'ar' | 'en' = 'ar') {
    const campaign = await this.get(id);
    const template = await this.templates.get(campaign.template_id);
    const channel = campaign.channel;
    const destination = to.trim();

    if (channel === 'push') {
      throw new UnprocessableEntityException({
        code: 'MKT_SEND_TEST_CHANNEL_UNSUPPORTED',
        message: 'A test message cannot be sent on the push channel.',
      });
    }

    const valid =
      channel === 'email' ? isEmail(destination) : isE164(destination);

    if (!valid) {
      throw new UnprocessableEntityException({
        code: 'MKT_SEND_TEST_DESTINATION_INVALID',
        message:
          channel === 'email'
            ? 'to must be a valid e-mail address.'
            : 'to must be a phone number in E.164 format (+9627...).',
      });
    }

    const provider = await this.providers.activeFor(channel);
    const impl = provider
      ? this.registry.get(provider.provider_code)
      : undefined;

    if (!provider || !impl) {
      throw new UnprocessableEntityException({
        code: 'MKT_NO_ACTIVE_PROVIDER',
        message: 'There is no active provider for this channel.',
      });
    }

    const vars = buildVars({
      customerName: 'Test Customer',
      restaurantName: (await this.restaurant.getProfile()).name,
      couponCode: 'TEST10',
      unsubscribeUrl: 'https://example.invalid/unsubscribe/test',
      linkUrl: 'https://example.invalid/c/test',
      occasionLabel: '',
    });
    const rendered = this.templates.render(template, locale, vars);
    const { segments } = messageCost('0', channel, rendered.body);
    const result = await impl
      .send({
        messageId: randomUUID(),
        channel,
        destination,
        customerId: randomUUID(),
        senderId: provider.sender_id,
        subject: rendered.subject,
        body: `[TEST] ${rendered.body}`,
        segments,
        config: provider.config,
        credentials: this.providers.credentialsOf(provider),
      })
      .catch((error: unknown) => ({
        ok: false as const,
        errorCode: 'PROVIDER_ERROR',
        errorMessage: error instanceof Error ? error.message : 'Provider error',
      }));

    return {
      campaign_id: id,
      channel,
      to: destination,
      provider: provider.provider_code,
      ok: result.ok,
      provider_message_id:
        'providerMessageId' in result
          ? (result.providerMessageId ?? null)
          : null,
      error_code: result.ok ? null : (result.errorCode ?? null),
      error_message: result.ok ? null : (result.errorMessage ?? null),
    };
  }

  /* ------------------------------ schedule ------------------------------ */

  /* what would happen if the campaign were scheduled at this time */
  async scheduleEvaluate(
    id: string,
    scheduledAt: Date,
    policy?: 'defer' | 'reject',
  ) {
    const campaign = await this.get(id);
    const effective = policy ?? campaign.send_window_policy;
    const open = await this.settings.nextOpen(scheduledAt);

    if (open !== null && effective === 'reject') {
      throw new UnprocessableEntityException({
        code: 'OUTSIDE_SEND_WINDOW',
        message: 'The scheduled time is outside the allowed sending window.',
        next_window_open_at: open,
      });
    }

    return {
      requested_at: scheduledAt,
      actual_send_time: open ?? scheduledAt,
      deferred: open !== null,
      defer_reason: open !== null ? 'outside_send_window_or_blocked_day' : null,
    };
  }

  async schedule(
    id: string,
    dto: ScheduleCampaignDto,
    user: AuthenticatedUserContext,
  ) {
    const campaign = await this.get(id);

    if (campaign.status !== 'draft' && campaign.status !== 'scheduled') {
      throw new ConflictException({
        code: 'MKT_CAMPAIGN_NOT_LAUNCHABLE',
        message: 'Only a draft or scheduled campaign can be scheduled.',
      });
    }

    this.assertApproved(campaign);

    const at = this.assertFuture(dto.scheduled_at) as Date;
    const evaluation = await this.scheduleEvaluate(
      id,
      at,
      dto.send_window_policy,
    );

    await this.preflight(campaign);
    await this.db()('mkt_campaigns')
      .withSchema(APP)
      .where({ id })
      .update({
        status: 'scheduled',
        scheduled_at: at,
        send_window_policy:
          dto.send_window_policy ?? campaign.send_window_policy,
        updated_at: this.db().fn.now(),
        updated_by: user.claims.sub,
      });

    return { campaign: await this.get(id), ...evaluation };
  }

  /* ------------------------------ launch ------------------------------ */

  private assertApproved(campaign: CampaignRow): void {
    if (!campaign.approved_at) {
      throw new UnprocessableEntityException({
        code: 'MKT_CAMPAIGN_NOT_APPROVED',
        message:
          'The campaign must be approved before it is scheduled or launched.',
      });
    }
  }

  /* template, opt-out and provider checks that need no audience */
  private async preflight(campaign: CampaignRow): Promise<TemplateRow> {
    const template = await this.loadTemplate(
      campaign.template_id,
      campaign.channel,
    );

    if (!this.templates.hasOptOut(template)) {
      throw new UnprocessableEntityException({
        code: 'MISSING_OPT_OUT',
        message:
          'A marketing message must contain {{unsubscribe_url}} in every language body.',
      });
    }

    const provider = await this.providers.activeFor(campaign.channel);

    if (!provider || !this.registry.get(provider.provider_code)) {
      throw new UnprocessableEntityException({
        code: 'MKT_NO_ACTIVE_PROVIDER',
        message: 'No active message provider is configured for this channel.',
      });
    }

    return template;
  }

  async launch(
    id: string,
    idempotencyKey: string,
    user: AuthenticatedUserContext,
  ) {
    const campaign = await this.get(id);

    /* the same key again returns the first result, nothing is created twice */
    if (campaign.launch_idempotency_key === idempotencyKey) {
      return this.launchSummary(campaign);
    }

    if (campaign.status !== 'draft' && campaign.status !== 'scheduled') {
      throw new ConflictException({
        code: 'MKT_CAMPAIGN_NOT_LAUNCHABLE',
        message: `A ${campaign.status} campaign cannot be launched.`,
      });
    }

    this.assertApproved(campaign);

    await this.preflight(campaign);

    const startsNow =
      !campaign.scheduled_at ||
      new Date(campaign.scheduled_at).getTime() <= Date.now() + 60_000;

    if (startsNow && campaign.send_window_policy === 'reject') {
      const open = await this.settings.nextOpen(new Date());

      if (open !== null) {
        throw new UnprocessableEntityException({
          code: 'OUTSIDE_SEND_WINDOW',
          message: 'It is outside the allowed sending window.',
          next_window_open_at: open,
        });
      }
    }

    try {
      await this.db()('mkt_campaigns').withSchema(APP).where({ id }).update({
        launch_idempotency_key: idempotencyKey,
        updated_at: this.db().fn.now(),
        updated_by: user.claims.sub,
      });
    } catch (error) {
      if ((error as { code?: string }).code === PG_UNIQUE_VIOLATION) {
        throw new ConflictException({
          code: 'IDEMPOTENCY_KEY_REUSED',
          message:
            'This Idempotency-Key was already used for another campaign.',
        });
      }

      throw error;
    }

    if (!startsNow) {
      await this.db()('mkt_campaigns')
        .withSchema(APP)
        .where({ id })
        .update({ status: 'scheduled' });

      return this.launchSummary(await this.get(id));
    }

    await this.start(id);

    return this.launchSummary(await this.get(id));
  }

  private async launchSummary(campaign: CampaignRow) {
    const result: unknown = await this.db().raw(
      `SELECT status, count(*)::int AS n FROM ${APP}.mkt_messages
        WHERE campaign_id = ? GROUP BY status`,
      [campaign.id],
    );
    const counts = rowsOf<{ status: string; n: number }>(result);
    const byStatus: Record<string, number> = {};

    for (const r of counts) byStatus[r.status] = Number(r.n);

    const queued =
      (byStatus.queued ?? 0) +
      (byStatus.sending ?? 0) +
      (byStatus.sent ?? 0) +
      (byStatus.delivered ?? 0) +
      (byStatus.failed ?? 0);
    const excluded: Record<string, number> = {};

    for (const [k, v] of Object.entries(byStatus)) {
      if (k.startsWith('suppressed_') || k === 'invalid_destination')
        excluded[k] = v;
    }

    return {
      campaign_id: campaign.id,
      status: campaign.status,
      scheduled_at: campaign.scheduled_at,
      recipient_count: queued,
      control_count: byStatus.control_holdout ?? 0,
      excluded_breakdown: excluded,
      estimated_cost: campaign.estimated_cost,
      currency: (await this.restaurant.getProfile()).currency_code,
    };
  }

  /*
   * Builds the recipient rows and starts the campaign. Used by launch and by
   * the scheduler. Anything wrong is refused before a single message exists.
   */
  async start(id: string): Promise<void> {
    const campaign = await this.get(id);

    if (campaign.status !== 'draft' && campaign.status !== 'scheduled') return;

    const template = await this.preflight(campaign);
    const audience = await this.resolveAudience(campaign);

    if (audience.eligible.length === 0) {
      throw new UnprocessableEntityException({
        code: 'AUDIENCE_EMPTY',
        message:
          'No customer can be messaged: check the audience rules, consents and the suppression list.',
        excluded_breakdown: audience.breakdown,
      });
    }

    const { cost, control } = await this.estimate(campaign, template, audience);

    if (campaign.budget_limit !== null && cost.gt(campaign.budget_limit)) {
      throw new UnprocessableEntityException({
        code: 'BUDGET_EXCEEDED',
        message: 'The estimated cost is more than the campaign budget limit.',
        estimated: cost.toFixed(4),
        limit: campaign.budget_limit,
      });
    }

    await this.budgets.assertCanSpend(campaign.channel, cost.toFixed(4));

    const provider = await this.providers.activeFor(campaign.channel);

    if (
      provider &&
      provider.credit_balance !== null &&
      cost.gt(provider.credit_balance)
    ) {
      throw new UnprocessableEntityException({
        code: `INSUFFICIENT_${campaign.channel.toUpperCase()}_CREDIT`,
        message: 'The provider credit does not cover the estimated cost.',
        shortfall: cost.minus(provider.credit_balance).toFixed(4),
      });
    }

    const rows = [...audience.eligible, ...audience.excluded].map((r) =>
      this.messageRow(campaign, template, r, control.has(r.id)),
    );

    for (let i = 0; i < rows.length; i += 500) {
      await this.db()('mkt_messages')
        .withSchema(APP)
        .insert(rows.slice(i, i + 500))
        .onConflict('idempotency_key')
        .ignore();
    }

    await this.db()('mkt_campaigns')
      .withSchema(APP)
      .where({ id })
      .update({
        status: 'running',
        started_at: this.db().fn.now(),
        estimated_cost: cost.toFixed(4),
        updated_at: this.db().fn.now(),
      });

    this.logger.log(
      `Campaign ${id} started: ${audience.eligible.length} eligible, ${audience.excluded.length} excluded`,
    );
  }

  private messageRow(
    campaign: CampaignRow,
    template: TemplateRow,
    r: AudienceCandidate,
    isControl: boolean,
  ): Record<string, unknown> {
    let status: string = r.status === 'eligible' ? 'queued' : r.status;

    if (r.status === 'eligible' && isControl) status = 'control_holdout';

    return {
      campaign_id: campaign.id,
      customer_id: r.id,
      template_id: campaign.template_id,
      locale: campaign.locale,
      channel: r.channel,
      fallback_channel: r.switched_from ? null : campaign.fallback_channel,
      switched_from_channel: r.switched_from,
      message_class: template.message_class,
      idempotency_key: `c:${campaign.id}:${r.id}`,
      status,
      is_control: status === 'control_holdout',
      destination: r.destination,
      coupon_code: campaign.coupon_code,
      link_url: campaign.link_url,
      tracking_token: randomToken(16),
    };
  }

  /* ------------------------------ control ------------------------------ */

  async pause(id: string, reason: string): Promise<CampaignRow> {
    const c = await this.get(id);

    if (c.status !== 'running') {
      throw new ConflictException({
        code: 'MKT_CAMPAIGN_NOT_RUNNING',
        message: 'Only a running campaign can be paused.',
      });
    }

    await this.db()('mkt_campaigns').withSchema(APP).where({ id }).update({
      status: 'paused',
      pause_reason: reason,
      updated_at: this.db().fn.now(),
    });

    return this.get(id);
  }

  async resume(id: string): Promise<CampaignRow> {
    const c = await this.get(id);

    if (c.status !== 'paused') {
      throw new ConflictException({
        code: 'MKT_CAMPAIGN_NOT_PAUSED',
        message: 'Only a paused campaign can be resumed.',
      });
    }

    await this.db()('mkt_campaigns').withSchema(APP).where({ id }).update({
      status: 'running',
      pause_reason: null,
      updated_at: this.db().fn.now(),
    });

    return this.get(id);
  }

  /*
   * Cancel: nothing queued is sent any more; what was already sent stays
   * sent and only the real cost of those messages is kept.
   */
  async cancel(
    id: string,
    reason: string,
    user: AuthenticatedUserContext,
  ): Promise<CampaignRow> {
    const c = await this.get(id);

    if (!['draft', 'scheduled', 'running', 'paused'].includes(c.status)) {
      throw new ConflictException({
        code: 'MKT_CAMPAIGN_NOT_CANCELLABLE',
        message: `A ${c.status} campaign cannot be cancelled.`,
      });
    }

    await this.db().transaction(async (trx) => {
      await trx('mkt_messages')
        .withSchema(APP)
        .where({ campaign_id: id })
        .whereIn('status', ['queued', 'sending'])
        .update({ status: 'cancelled', updated_at: trx.fn.now() });
      await trx.raw(
        `UPDATE ${APP}.mkt_campaigns
            SET status = 'cancelled', cancelled_at = now(), cancel_reason = ?,
                actual_cost = (SELECT COALESCE(sum(cost_amount), 0)
                                 FROM ${APP}.mkt_messages WHERE campaign_id = ?),
                updated_at = now(), updated_by = ?
          WHERE id = ?`,
        [reason, id, user.claims.sub, id],
      );
    });

    return this.get(id);
  }
}
