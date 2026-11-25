import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import { DatabaseService } from '../../database/database.service';

import type {
  DateRangeQueryDto,
  ListAlertsQueryDto,
  ListApplicationsQueryDto,
  ListVariancesQueryDto,
  ReviewVarianceDto,
} from './dto/runtime.dto';
import { APP, notFound, pageOf } from './promotions.common';

export interface AppRow {
  id: string;
  order_id: string;
  promotion_id: string;
  promotion_code: string;
  version_no: number;
  promo_type: string;
  status: string;
  total_discount: string;
  business_date: string;
  [key: string]: unknown;
}

/* read-only reporting over the immutable application / ledger tables */
@Injectable()
export class PromotionReportsService {
  constructor(private readonly databaseService: DatabaseService) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  private ranged<T extends Knex.QueryBuilder>(
    q: T,
    query: DateRangeQueryDto,
    alias = 'a',
  ): T {
    if (query.from) q.where(`${alias}.business_date`, '>=', query.from);
    if (query.to) q.where(`${alias}.business_date`, '<=', query.to);
    if (query.branch_id) q.where(`${alias}.branch_id`, query.branch_id);
    if (query.channel) q.where(`${alias}.channel_code`, query.channel);
    if (query.version_no) q.where(`${alias}.version_no`, query.version_no);

    return q;
  }

  /* ------------------------ audit of applications -------------------- */

  async applications(query: ListApplicationsQueryDto) {
    const { page, limit, offset } = pageOf(query.page, query.limit, 50);
    const base = this.ranged(
      this.db()('prm_applications as a').withSchema(APP),
      query,
    );

    if (query.promotion_code)
      base.where('a.promotion_code', query.promotion_code);
    if (query.promotion_id) base.where('a.promotion_id', query.promotion_id);
    if (query.order_id) base.where('a.order_id', query.order_id);
    if (query.customer_id) base.where('a.customer_id', query.customer_id);
    if (query.status) base.where('a.status', query.status);

    const counted = await base
      .clone()
      .count<{ count: string }[]>('a.id as count')
      .first();
    const data = await base
      .clone()
      .orderBy('a.created_at', 'desc')
      .limit(limit)
      .offset(offset)
      .select<AppRow[]>(
        'a.id',
        'a.order_id',
        'a.branch_id',
        'a.promotion_id',
        'a.promotion_code',
        'a.version_no',
        'a.promo_type',
        'a.status',
        'a.total_discount',
        'a.delivery_fee_discount',
        'a.free_item_value',
        'a.capped_amount',
        'a.channel_code',
        'a.customer_id',
        'a.coupon_id',
        'a.business_date',
        'a.created_at',
      );
    const total = Number(counted?.count ?? 0);

    return { data, page, limit, total, has_next: offset + data.length < total };
  }

  async application(id: string) {
    const app = await this.db()('prm_applications')
      .withSchema(APP)
      .where({ id })
      .select<AppRow[]>('*')
      .first();

    if (!app)
      throw notFound('PRM_APPLICATION_NOT_FOUND', 'Application was not found.');

    const lines = await this.db()('prm_application_lines')
      .withSchema(APP)
      .where({ application_id: id })
      .orderBy('line_no')
      .select<Record<string, unknown>[]>('*');

    return { ...app, lines };
  }

  async orderApplications(orderId: string) {
    const items = await this.db()('prm_applications')
      .withSchema(APP)
      .where({ order_id: orderId })
      .orderBy('created_at')
      .select<AppRow[]>('*');

    return { items };
  }

  private async codeOf(id: string): Promise<string> {
    const row = await this.db()('prm_promotions')
      .withSchema(APP)
      .where({ id })
      .select<{ code: string }[]>('code')
      .first();

    if (!row) throw notFound('PRM_NOT_FOUND', 'The promotion was not found.');

    return row.code;
  }

  async performanceById(id: string, query: DateRangeQueryDto) {
    return this.performance(query, await this.codeOf(id));
  }

  async timeseriesById(id: string, query: DateRangeQueryDto) {
    return this.timeseries(await this.codeOf(id), query);
  }

  async auditEvents(id: string, query: DateRangeQueryDto) {
    const { page, limit, offset } = pageOf(query.page, query.limit, 50);
    const base = this.db()('prm_audit_events')
      .withSchema(APP)
      .where({ promotion_id: id });
    const counted = await base
      .clone()
      .count<{ count: string }[]>('id as count')
      .first();
    const data = await base
      .clone()
      .orderBy('created_at', 'desc')
      .limit(limit)
      .offset(offset)
      .select<Record<string, unknown>[]>('*');
    const total = Number(counted?.count ?? 0);

    return { data, page, limit, total, has_next: offset + data.length < total };
  }

  /* ----------------------------- performance ------------------------- */

  async performance(query: DateRangeQueryDto, promotionCode?: string) {
    const q = this.ranged(
      this.db()('prm_applications as a').withSchema(APP),
      query,
    ).where('a.status', 'committed');

    if (promotionCode) q.where('a.promotion_code', promotionCode);

    const items = await q
      .groupBy('a.promotion_code')
      .orderByRaw('SUM(a.total_discount) DESC')
      .select<
        {
          promotion_code: string;
          orders: string;
          discount_total: string;
          delivery_fee_discount: string;
          free_item_value: string;
          gross_total: string;
          avg_discount: string;
          unique_customers: string;
        }[]
      >(
        'a.promotion_code',
        this.db().raw('COUNT(DISTINCT a.order_id)::text AS orders'),
        this.db().raw('SUM(a.total_discount)::text AS discount_total'),
        this.db().raw(
          'SUM(a.delivery_fee_discount)::text AS delivery_fee_discount',
        ),
        this.db().raw('SUM(a.free_item_value)::text AS free_item_value'),
        this.db().raw('SUM(a.order_gross)::text AS gross_total'),
        this.db().raw('ROUND(AVG(a.total_discount), 4)::text AS avg_discount'),
        this.db().raw(
          'COUNT(DISTINCT a.customer_id)::text AS unique_customers',
        ),
      );
    const reversed = await this.ranged(
      this.db()('prm_applications as a').withSchema(APP),
      query,
    )
      .where('a.status', 'reversed')
      .groupBy('a.promotion_code')
      .select<{ promotion_code: string; reversed: string }[]>(
        'a.promotion_code',
        this.db().raw('COUNT(*)::text AS reversed'),
      );
    const rev = new Map(reversed.map((r) => [r.promotion_code, r.reversed]));

    return {
      items: items.map((i) => ({
        ...i,
        reversed_orders: rev.get(i.promotion_code) ?? '0',
      })),
    };
  }

  async timeseries(promotionCode: string, query: DateRangeQueryDto) {
    const unit =
      query.granularity === 'week' || query.granularity === 'month'
        ? query.granularity
        : 'day';
    const q = this.ranged(
      this.db()('prm_applications as a').withSchema(APP),
      query,
    )
      .where('a.status', 'committed')
      .where('a.promotion_code', promotionCode);
    const points = await q
      .groupByRaw(`date_trunc('${unit}', a.business_date)`)
      .orderByRaw(`date_trunc('${unit}', a.business_date)`)
      .select<{ bucket: string; orders: string; discount_total: string }[]>(
        this.db().raw(
          `to_char(date_trunc('${unit}', a.business_date), 'YYYY-MM-DD') AS bucket`,
        ),
        this.db().raw('COUNT(DISTINCT a.order_id)::text AS orders'),
        this.db().raw('SUM(a.total_discount)::text AS discount_total'),
      );

    return { promotion_code: promotionCode, granularity: unit, points };
  }

  /* FR-PRM-022 — what the promotions cost, by promotion and branch */
  async costReport(query: DateRangeQueryDto) {
    const items = await this.ranged(
      this.db()('prm_applications as a').withSchema(APP),
      query,
    )
      .where('a.status', 'committed')
      .groupBy('a.promotion_code', 'a.branch_id')
      .orderBy('a.promotion_code')
      .select<
        {
          promotion_code: string;
          branch_id: string;
          orders: string;
          discount_total: string;
          delivery_fee_discount: string;
          free_item_value: string;
        }[]
      >(
        'a.promotion_code',
        'a.branch_id',
        this.db().raw('COUNT(DISTINCT a.order_id)::text AS orders'),
        this.db().raw('SUM(a.total_discount)::text AS discount_total'),
        this.db().raw(
          'SUM(a.delivery_fee_discount)::text AS delivery_fee_discount',
        ),
        this.db().raw('SUM(a.free_item_value)::text AS free_item_value'),
      );

    return { items };
  }

  /* ------------------------- offline variances ----------------------- */

  async variances(query: ListVariancesQueryDto) {
    const { page, limit, offset } = pageOf(query.page, query.limit, 50);
    const base = this.db()('prm_offline_variances as v').withSchema(APP);

    if (query.review_status) base.where('v.review_status', query.review_status);
    if (query.branch_id) base.where('v.branch_id', query.branch_id);
    if (query.from) base.where('v.created_at', '>=', query.from);
    if (query.to)
      base.where(
        'v.created_at',
        '<',
        this.db().raw(`(?::date + 1)`, [query.to]),
      );

    const counted = await base
      .clone()
      .count<{ count: string }[]>('v.id as count')
      .first();
    const data = await base
      .clone()
      .orderBy('v.created_at', 'desc')
      .limit(limit)
      .offset(offset)
      .select<Record<string, unknown>[]>('v.*');
    const total = Number(counted?.count ?? 0);

    return { data, page, limit, total, has_next: offset + data.length < total };
  }

  async reviewVariance(
    id: string,
    dto: ReviewVarianceDto,
    user: AuthenticatedUserContext,
  ) {
    const updated = await this.db()('prm_offline_variances')
      .withSchema(APP)
      .where({ id, review_status: 'pending_review' })
      .update({
        review_status: dto.review_status,
        review_note: dto.review_note ?? null,
        reviewed_by: user.claims.sub,
        reviewed_at: this.db().fn.now(),
      });

    if (updated === 0) {
      throw notFound(
        'PRM_VARIANCE_NOT_FOUND',
        'No pending variance with this id.',
      );
    }

    return { id, review_status: dto.review_status };
  }

  /* ------------------------------ alerts ----------------------------- */

  async alerts(query: ListAlertsQueryDto) {
    const q = this.db()('prm_alerts')
      .withSchema(APP)
      .orderBy('created_at', 'desc')
      .limit(200);

    if (query.open_only) q.whereNull('acknowledged_at');

    const items = await q.select<Record<string, unknown>[]>('*');

    return { items };
  }

  async acknowledgeAlert(id: string) {
    const updated = await this.db()('prm_alerts')
      .withSchema(APP)
      .where({ id })
      .whereNull('acknowledged_at')
      .update({ acknowledged_at: this.db().fn.now() });

    if (updated === 0)
      throw notFound('PRM_ALERT_NOT_FOUND', 'No open alert with this id.');

    return { id, acknowledged: true };
  }
}
