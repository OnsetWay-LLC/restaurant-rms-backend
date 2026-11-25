import {
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { DatabaseService } from '../../../database/database.service';
import type { CampaignRow, Page } from '../common/mkt-types';
import { hasPermission, rowsOf } from '../common/mkt-util';
import type { RoiReportQueryDto } from '../dto/marketing.dto';
import { APP } from '../marketing.constants';
import { MktSettingsService } from '../settings/settings.service';

export interface DeliveryAgg {
  sent: number;
  delivered: number;
  failed: number;
  pending: number;
  deferred: number;
  excluded: number;
  control: number;
  opened: number;
  clicked: number;
  segments: number;
  cost: string;
}

export interface AttributionAgg {
  invoices: number;
  revenue: string;
  control_invoices: number;
  control_revenue: string;
  margin: string | null;
}

const MIN_SAMPLE = 100;

function pct(part: number, whole: number): string {
  if (whole === 0) return '0.00';

  return new Decimal(part).div(whole).times(100).toFixed(2);
}

/*
 * FR-MKT-008 — campaign reports: delivery counts, opt-outs, attributed
 * revenue (invoice of the customer within the attribution window, or the
 * campaign coupon) and the control-group lift. Cost, margin and ROI are only
 * shown to users with marketing.analytics.view_margin.
 */
@Injectable()
export class ReportsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly settings: MktSettingsService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  private async campaign(id: string): Promise<CampaignRow> {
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

  private async delivery(id: string): Promise<DeliveryAgg> {
    const result: unknown = await this.db().raw(
      `SELECT
         count(*) FILTER (WHERE status IN ('sent','delivered'))::int AS sent,
         count(*) FILTER (WHERE delivered_at IS NOT NULL)::int AS delivered,
         count(*) FILTER (WHERE status = 'failed')::int AS failed,
         count(*) FILTER (WHERE status IN ('queued','sending'))::int AS pending,
         count(*) FILTER (WHERE status = 'queued' AND next_attempt_at > now())::int AS deferred,
         count(*) FILTER (WHERE status LIKE 'suppressed\\_%' OR status = 'invalid_destination')::int AS excluded,
         count(*) FILTER (WHERE status = 'control_holdout')::int AS control,
         count(*) FILTER (WHERE opened_at IS NOT NULL)::int AS opened,
         count(*) FILTER (WHERE clicked_at IS NOT NULL)::int AS clicked,
         COALESCE(sum(segments_count) FILTER (WHERE status IN ('sent','delivered')), 0)::int AS segments,
         COALESCE(sum(cost_amount), 0)::numeric(18,4)::text AS cost
       FROM ${APP}.mkt_messages WHERE campaign_id = ?`,
      [id],
    );

    return rowsOf<DeliveryAgg>(result)[0];
  }

  private async attribution(id: string): Promise<AttributionAgg> {
    const result: unknown = await this.db().raw(
      `SELECT
         count(*) FILTER (WHERE NOT is_control AND reversed_at IS NULL)::int AS invoices,
         COALESCE(sum(revenue_amount) FILTER (WHERE NOT is_control AND reversed_at IS NULL), 0)::numeric(18,4)::text AS revenue,
         count(*) FILTER (WHERE is_control AND reversed_at IS NULL)::int AS control_invoices,
         COALESCE(sum(revenue_amount) FILTER (WHERE is_control AND reversed_at IS NULL), 0)::numeric(18,4)::text AS control_revenue,
         sum(margin_amount) FILTER (WHERE NOT is_control AND reversed_at IS NULL)::numeric(18,4)::text AS margin
       FROM ${APP}.mkt_attributions WHERE campaign_id = ?`,
      [id],
    );

    return rowsOf<AttributionAgg>(result)[0];
  }

  private async optOuts(id: string): Promise<number> {
    const result: unknown = await this.db().raw(
      `SELECT count(DISTINCT customer_id)::int AS n FROM ${APP}.mkt_consents
        WHERE campaign_id = ? AND status = 'withdrawn'`,
      [id],
    );

    return rowsOf<{ n: number }>(result)[0].n;
  }

  /* one campaign: what the performance endpoint and the ROI report share */
  private async summarize(c: CampaignRow, user: AuthenticatedUserContext) {
    const d = await this.delivery(c.id);
    const a = await this.attribution(c.id);
    const optOuts = await this.optOuts(c.id);
    const canSeeMargin = hasPermission(user, 'marketing.analytics.view_margin');
    const treatedAvg =
      d.sent > 0 ? new Decimal(a.revenue).div(d.sent) : new Decimal(0);
    const controlAvg =
      d.control > 0
        ? new Decimal(a.control_revenue).div(d.control)
        : new Decimal(0);
    const base = {
      campaign_id: c.id,
      name: c.name,
      channel: c.channel,
      status: c.status,
      started_at: c.started_at,
      delivery: {
        sent: d.sent,
        delivered: d.delivered,
        failed: d.failed,
        pending: d.pending,
        deferred: d.deferred,
        excluded: d.excluded,
        control_holdout: d.control,
        opened: d.opened,
        clicked: d.clicked,
        opt_outs: optOuts,
        delivery_rate_pct: pct(d.delivered, d.sent),
        click_rate_pct: pct(d.clicked, d.sent),
        opt_out_rate_pct: pct(optOuts, d.sent),
      },
      attribution: {
        invoices: a.invoices,
        revenue: a.revenue,
      },
      control_group: {
        treated_customers: d.sent,
        control_customers: d.control,
        treated_avg_revenue: treatedAvg.toFixed(4),
        control_avg_revenue: controlAvg.toFixed(4),
        incremental_revenue_per_customer: treatedAvg
          .minus(controlAvg)
          .toFixed(4),
        /* BR-MKT-12: too small a sample is never reported as a result */
        conclusive: d.sent >= MIN_SAMPLE && d.control >= MIN_SAMPLE,
      },
    };

    if (!canSeeMargin) return { ...base, margin_hidden: true };

    const cost = new Decimal(d.cost);
    const margin = a.margin === null ? null : new Decimal(a.margin);

    return {
      ...base,
      margin_hidden: false,
      cost: {
        message_cost: cost.toFixed(4),
        estimated: c.estimated_cost,
        remaining_unsent: d.pending,
      },
      margin: margin ? margin.toFixed(4) : null,
      /* COGS comes from INV and is not wired yet: margin and ROI stay null */
      roi:
        margin && cost.gt(0) ? margin.minus(cost).div(cost).toFixed(2) : null,
      revenue_to_cost: cost.gt(0)
        ? new Decimal(a.revenue).div(cost).toFixed(2)
        : null,
    };
  }

  async performance(id: string, user: AuthenticatedUserContext) {
    return this.summarize(await this.campaign(id), user);
  }

  async roi(query: RoiReportQueryDto, user: AuthenticatedUserContext) {
    const q = this.db()('mkt_campaigns')
      .withSchema(APP)
      .whereIn('status', ['running', 'paused', 'completed', 'cancelled'])
      .select<CampaignRow[]>('*')
      .orderBy('started_at', 'desc');

    if (query.from) q.where('started_at', '>=', query.from);
    if (query.to) q.where('started_at', '<', query.to);
    if (query.channel) q.where({ channel: query.channel });

    const rows = await q;
    const campaigns = [];

    for (const c of rows) campaigns.push(await this.summarize(c, user));

    return { campaigns };
  }

  async attributions(
    id: string,
    page: number,
    limit: number,
  ): Promise<Page<Record<string, unknown>>> {
    await this.campaign(id);

    const base = (): Knex.QueryBuilder =>
      this.db()('mkt_attributions as a')
        .withSchema(APP)
        .where('a.campaign_id', id);
    const [{ count }] =
      await base().count<{ count: string }[]>('a.id as count');
    const items = await base()
      .join('pos_invoices as i', 'i.id', 'a.invoice_id')
      .select<Record<string, unknown>[]>(
        'a.id',
        'a.invoice_id',
        'i.invoice_no',
        'a.customer_id',
        'a.attribution_type',
        'a.is_control',
        'a.revenue_amount',
        'a.cogs_amount',
        'a.margin_amount',
        'a.invoice_issued_at',
        'a.reversed_at',
      )
      .orderBy('a.invoice_issued_at', 'desc')
      .limit(limit)
      .offset((page - 1) * limit);

    return { items, total: Number(count), page, limit };
  }

  /* ----------------------------- attribution job ----------------------------- */

  /* the coupon path needs PRM's coupon tables; without them only the window applies */
  private async prmCouponsExist(): Promise<boolean> {
    const result: unknown = await this.db().raw(
      `SELECT count(*)::int AS n FROM information_schema.tables
        WHERE table_schema = ? AND table_name IN ('prm_coupons', 'prm_coupon_redemptions')`,
      [APP],
    );

    return rowsOf<{ n: number }>(result)[0].n === 2;
  }

  /*
   * Rebuilds the attribution of one campaign. An invoice belongs to one
   * campaign only; a coupon match beats a time-window match. Refunded
   * invoices are marked reversed (the row stays, nothing is deleted).
   */
  async recompute(
    id: string,
    windowDays: number | undefined,
    userId: string | null,
  ) {
    const c = await this.campaign(id);

    if (!c.started_at) {
      throw new UnprocessableEntityException({
        code: 'MKT_CAMPAIGN_NOT_STARTED',
        message: 'The campaign has not started yet.',
      });
    }

    const s = await this.settings.get();
    const window =
      windowDays ?? c.attribution_window_days ?? s.attribution_window_days;
    const hasCoupon = await this.prmCouponsExist();

    await this.db().transaction(async (trx) => {
      if (
        windowDays !== undefined &&
        windowDays !== c.attribution_window_days
      ) {
        await trx('mkt_campaigns').withSchema(APP).where({ id }).update({
          attribution_window_days: windowDays,
          updated_at: trx.fn.now(),
          updated_by: userId,
        });
      }

      await trx.raw(
        `UPDATE ${APP}.mkt_attributions SET reversed_at = now()
          WHERE campaign_id = ? AND attribution_type = 'window' AND reversed_at IS NULL`,
        [id],
      );
      await trx.raw(
        `INSERT INTO ${APP}.mkt_attributions AS a
           (campaign_id, invoice_id, customer_id, attribution_type, is_control,
            revenue_amount, invoice_issued_at)
         SELECT DISTINCT ON (i.id) c.id, i.id, i.customer_id, 'window', m.is_control,
                (i.subtotal - i.discount_total), i.issued_at
           FROM ${APP}.mkt_campaigns c
           JOIN ${APP}.mkt_messages m ON m.campaign_id = c.id
           JOIN ${APP}.pos_invoices i ON i.customer_id = m.customer_id AND i.status = 'issued'
          WHERE c.id = ?
            AND ((m.status IN ('sent','delivered')
                  AND i.issued_at >= m.sent_at
                  AND i.issued_at < m.sent_at + make_interval(days => ?))
              OR (m.status = 'control_holdout'
                  AND i.issued_at >= c.started_at
                  AND i.issued_at < c.started_at + make_interval(days => ?)))
          ORDER BY i.id, m.sent_at DESC NULLS LAST
         ON CONFLICT (invoice_id) DO UPDATE
            SET revenue_amount = EXCLUDED.revenue_amount, reversed_at = NULL
          WHERE a.campaign_id = EXCLUDED.campaign_id`,
        [id, window, window],
      );

      if (hasCoupon) {
        await trx.raw(
          `INSERT INTO ${APP}.mkt_attributions AS a
             (campaign_id, invoice_id, customer_id, attribution_type, is_control,
              revenue_amount, invoice_issued_at)
           SELECT DISTINCT ON (i.id) c.id, i.id, i.customer_id, 'coupon', false,
                  (i.subtotal - i.discount_total), i.issued_at
             FROM ${APP}.mkt_campaigns c
             JOIN ${APP}.prm_coupons pc ON upper(pc.code) = upper(c.coupon_code)
             JOIN ${APP}.prm_coupon_redemptions r ON r.coupon_id = pc.id AND r.status = 'redeemed'
             JOIN ${APP}.pos_invoices i ON i.order_id = r.order_id
                  AND i.status = 'issued' AND i.customer_id IS NOT NULL
            WHERE c.id = ? AND c.coupon_code IS NOT NULL
              AND i.issued_at >= c.started_at
           ON CONFLICT (invoice_id) DO UPDATE
              SET campaign_id = EXCLUDED.campaign_id, attribution_type = 'coupon',
                  is_control = false, revenue_amount = EXCLUDED.revenue_amount,
                  reversed_at = NULL
            WHERE a.attribution_type = 'window' OR a.campaign_id = EXCLUDED.campaign_id`,
          [id],
        );
      }

      /* a cancelled or refunded invoice takes its revenue back */
      await trx.raw(
        `UPDATE ${APP}.mkt_attributions a SET reversed_at = now()
           FROM ${APP}.pos_invoices i
          WHERE a.invoice_id = i.id AND a.campaign_id = ?
            AND i.status <> 'issued' AND a.reversed_at IS NULL`,
        [id],
      );
    });

    const a = await this.attribution(id);

    return {
      campaign_id: id,
      attribution_window_days: window,
      coupon_matching: hasCoupon,
      invoices: a.invoices,
      revenue: a.revenue,
    };
  }

  /* hourly job: campaigns still inside their window keep their numbers fresh */
  async refreshRecent(): Promise<number> {
    const s = await this.settings.get();
    const rows = await this.db()('mkt_campaigns')
      .withSchema(APP)
      .whereIn('status', ['running', 'paused', 'completed'])
      .whereNotNull('started_at')
      .whereRaw(
        `started_at > now() - make_interval(days => COALESCE(attribution_window_days, ?) + 2)`,
        [s.attribution_window_days],
      )
      .select<{ id: string }[]>('id');
    for (const r of rows) await this.recompute(r.id, undefined, null);

    return rows.length;
  }
}
