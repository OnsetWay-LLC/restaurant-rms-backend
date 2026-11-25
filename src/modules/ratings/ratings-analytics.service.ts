import { HttpStatus, Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import {
  applyBranchScope,
  assertBranchInScope,
} from '../../auth/authorization/data-scope';
import type { DataScope } from '../../auth/authorization/data-scope';
import { hasPermissionForBranch } from '../../auth/authorization/permission-check';
import { DatabaseService } from '../../database/database.service';

import type { AnalyticsQueryDto } from './dto/ratings.dto';
import { APP, rtgError } from './ratings.constants';

export interface KpiRow {
  count: string;
  avg_overall: string | null;
  avg_food: string | null;
  avg_service: string | null;
  avg_ambiance: string | null;
  avg_waiter: string | null;
  low_count: string;
  responded: string;
}

const BUCKETS: Record<string, string> = {
  day: 'day',
  week: 'week',
  month: 'month',
};
const EXPORT_LIMIT = 50000;

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';

  const text =
    value instanceof Date
      ? value.toISOString()
      : typeof value === 'string'
        ? value
        : typeof value === 'number' || typeof value === 'boolean'
          ? String(value)
          : '';

  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/*
 * FR-RTG-006/007/010: dashboards read PUBLISHED ratings only (flagged / hidden /
 * removed never count). Waiter figures need rtg.rating.view_staff. Averages are
 * computed live from the indexed tables (no materialized view): ranges of a
 * quarter on a single restaurant are small; revisit if it ever is not.
 */
@Injectable()
export class RatingAnalyticsService {
  constructor(private readonly databaseService: DatabaseService) {}

  private db() {
    return this.databaseService.getConnection();
  }

  private scoped(
    query: AnalyticsQueryDto,
    scope: DataScope,
  ): Knex.QueryBuilder {
    if (query.branch_id) assertBranchInScope(scope, query.branch_id);

    const from =
      query.from ?? new Date(Date.now() - 30 * 86400000).toISOString();
    const q = this.db()('rtg_ratings as r')
      .withSchema(APP)
      .leftJoin('rtg_settings as s', 's.branch_id', 'r.branch_id')
      .where('r.status', 'published')
      .where('r.server_received_at', '>=', from);

    applyBranchScope(q, 'r.branch_id', scope);

    if (query.branch_id) void q.where('r.branch_id', query.branch_id);
    if (query.to) void q.where('r.server_received_at', '<=', query.to);
    if (query.channel) void q.where('r.source_channel', query.channel);

    return q;
  }

  private kpiColumns(): Knex.Raw[] {
    const db = this.db();

    return [
      db.raw('COUNT(*)::text as count'),
      db.raw('ROUND(AVG(r.overall_rating)::numeric, 2)::text as avg_overall'),
      db.raw('ROUND(AVG(r.food_rating)::numeric, 2)::text as avg_food'),
      db.raw('ROUND(AVG(r.service_rating)::numeric, 2)::text as avg_service'),
      db.raw('ROUND(AVG(r.ambiance_rating)::numeric, 2)::text as avg_ambiance'),
      db.raw('ROUND(AVG(r.waiter_rating)::numeric, 2)::text as avg_waiter'),
      db.raw(
        'COUNT(*) FILTER (WHERE r.overall_rating <= COALESCE(s.low_threshold, 2))::text as low_count',
      ),
      db.raw(
        'COUNT(*) FILTER (WHERE r.responded_at IS NOT NULL)::text as responded',
      ),
    ];
  }

  async summary(query: AnalyticsQueryDto, scope: DataScope) {
    const db = this.db();
    const bucket = BUCKETS[query.bucket ?? 'day'] ?? 'day';
    const kpi = await this.scoped(query, scope).select<KpiRow[]>(
      ...this.kpiColumns(),
    );
    const distribution = await this.scoped(query, scope)
      .groupBy('r.overall_rating')
      .orderBy('r.overall_rating')
      .select<{ stars: number; count: string }[]>(
        'r.overall_rating as stars',
        db.raw('COUNT(*)::text as count'),
      );
    const trend = await this.scoped(query, scope)
      .groupByRaw(`date_trunc('${bucket}', r.server_received_at)`)
      .orderByRaw(`date_trunc('${bucket}', r.server_received_at)`)
      .select<{ period: string; count: string; avg_overall: string }[]>(
        db.raw(
          `date_trunc('${bucket}', r.server_received_at)::date::text as period`,
        ),
        db.raw('COUNT(*)::text as count'),
        db.raw('ROUND(AVG(r.overall_rating)::numeric, 2)::text as avg_overall'),
      );
    const byChannel = await this.scoped(query, scope)
      .groupBy('r.source_channel')
      .orderByRaw('COUNT(*) DESC')
      .select<{ source_channel: string; count: string; avg_overall: string }[]>(
        'r.source_channel',
        db.raw('COUNT(*)::text as count'),
        db.raw('ROUND(AVG(r.overall_rating)::numeric, 2)::text as avg_overall'),
      );
    const pendingQ = db('rtg_ratings as r')
      .withSchema(APP)
      .where('r.status', 'flagged');

    applyBranchScope(pendingQ, 'r.branch_id', scope);

    if (query.branch_id) void pendingQ.where('r.branch_id', query.branch_id);

    const pending = await pendingQ.select<{ n: string }[]>(
      db.raw('COUNT(*)::text as n'),
    );
    const k = kpi[0];
    const count = Number(k?.count ?? 0);

    return {
      kpi: {
        count,
        avg_overall: k?.avg_overall ?? null,
        avg_food: k?.avg_food ?? null,
        avg_service: k?.avg_service ?? null,
        avg_ambiance: k?.avg_ambiance ?? null,
        avg_waiter: k?.avg_waiter ?? null,
        low_count: Number(k?.low_count ?? 0),
        low_pct:
          count > 0
            ? Math.round((Number(k?.low_count ?? 0) / count) * 1000) / 10
            : null,
        responded_pct:
          count > 0
            ? Math.round((Number(k?.responded ?? 0) / count) * 1000) / 10
            : null,
        flagged_pending: Number(pending[0]?.n ?? 0),
      },
      distribution,
      trend,
      by_channel: byChannel,
    };
  }

  async branches(query: AnalyticsQueryDto, scope: DataScope) {
    const db = this.db();

    return {
      items: await this.scoped(query, scope)
        .join('branches as b', 'b.id', 'r.branch_id')
        .groupBy('r.branch_id', 'b.name')
        .orderByRaw('AVG(r.overall_rating) ASC')
        .select<(KpiRow & { branch_id: string; branch_name: string })[]>(
          'r.branch_id',
          db.raw('b.name as branch_name'),
          ...this.kpiColumns(),
        ),
    };
  }

  /* FR-RTG-007 + 010: per waiter, only with rtg.rating.view_staff */
  async waiters(
    query: AnalyticsQueryDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    if (
      !hasPermissionForBranch(
        user.authorization.assignments,
        'rtg.rating.view_staff',
        query.branch_id ?? null,
      )
    ) {
      throw rtgError(
        HttpStatus.FORBIDDEN,
        'PERMISSION_DENIED',
        'The waiter report needs rtg.rating.view_staff.',
      );
    }

    const db = this.db();
    const minCount = query.min_count ?? 5;
    const rows = await this.scoped(query, scope)
      .join('sec_users as u', 'u.id', 'r.waiter_user_id')
      .groupBy('r.waiter_user_id', 'u.full_name')
      .orderByRaw('AVG(r.waiter_rating) ASC NULLS LAST')
      .select<(KpiRow & { waiter_user_id: string; waiter_name: string })[]>(
        'r.waiter_user_id',
        db.raw('u.full_name as waiter_name'),
        ...this.kpiColumns(),
      );

    return {
      min_count: minCount,
      items: rows.map((r) => ({
        ...r,
        enough_data: Number(r.count) >= minCount,
      })),
    };
  }

  /* per item aggregate (FR: rating per item) */
  async items(query: AnalyticsQueryDto, scope: DataScope) {
    const db = this.db();
    const minCount = query.min_count ?? 1;
    const order =
      query.sort === 'best'
        ? 'AVG(i.rating) DESC'
        : query.sort === 'count'
          ? 'COUNT(*) DESC'
          : 'AVG(i.rating) ASC';

    return {
      items: await this.scoped(query, scope)
        .join('rtg_item_ratings as i', 'i.rating_id', 'r.id')
        .whereNotNull('i.item_id')
        .groupBy('i.item_id')
        .havingRaw('COUNT(*) >= ?', [minCount])
        .orderByRaw(order)
        .limit(500)
        .select<
          {
            item_id: string;
            item_name: string;
            count: string;
            avg_rating: string;
            low_count: string;
            last_rated_at: Date;
          }[]
        >(
          'i.item_id',
          db.raw('MAX(i.item_name) as item_name'),
          db.raw('COUNT(*)::text as count'),
          db.raw('ROUND(AVG(i.rating)::numeric, 2)::text as avg_rating'),
          db.raw(
            'COUNT(*) FILTER (WHERE i.rating <= COALESCE(s.item_low_threshold, 2))::text as low_count',
          ),
          db.raw('MAX(r.server_received_at) as last_rated_at'),
        ),
    };
  }

  /* one item: average, stars and the latest comments (for the menu card) */
  async itemSummary(
    itemId: string,
    query: AnalyticsQueryDto,
    scope: DataScope,
  ) {
    const db = this.db();
    const base = () =>
      this.scoped(query, scope)
        .join('rtg_item_ratings as i', 'i.rating_id', 'r.id')
        .where('i.item_id', itemId);
    const totals = await base().select<
      { count: string; avg_rating: string | null }[]
    >(
      db.raw('COUNT(*)::text as count'),
      db.raw('ROUND(AVG(i.rating)::numeric, 2)::text as avg_rating'),
    );
    const distribution = await base()
      .groupBy('i.rating')
      .orderBy('i.rating')
      .select<{ stars: number; count: string }[]>(
        'i.rating as stars',
        db.raw('COUNT(*)::text as count'),
      );
    const recent = await base()
      .whereNotNull('i.comment')
      .orderBy('r.server_received_at', 'desc')
      .limit(10)
      .select<{ rating: number; comment: string; rated_at: Date }[]>(
        'i.rating',
        'i.comment',
        'r.server_received_at as rated_at',
      );

    return {
      item_id: itemId,
      count: Number(totals[0]?.count ?? 0),
      avg_rating: totals[0]?.avg_rating ?? null,
      distribution,
      recent_comments: recent,
    };
  }

  /* CSV; the employee column only for rtg.rating.view_staff (FR-RTG-010) */
  async exportCsv(
    query: AnalyticsQueryDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<{ filename: string; csv: string }> {
    const withStaff = hasPermissionForBranch(
      user.authorization.assignments,
      'rtg.rating.view_staff',
      query.branch_id ?? null,
    );
    const rows = await this.scoped(query, scope)
      .join('branches as b', 'b.id', 'r.branch_id')
      .leftJoin('sec_users as u', 'u.id', 'r.waiter_user_id')
      .leftJoin('pos_orders as o', 'o.id', 'r.order_id')
      .orderBy('r.server_received_at', 'desc')
      .limit(EXPORT_LIMIT + 1)
      .select<
        {
          server_received_at: Date;
          branch_name: string;
          source_channel: string;
          order_no: number | null;
          overall_rating: number;
          food_rating: number | null;
          service_rating: number | null;
          ambiance_rating: number | null;
          waiter_rating: number | null;
          comment: string | null;
          responded_at: Date | null;
          waiter_name: string | null;
        }[]
      >(
        'r.server_received_at',
        'b.name as branch_name',
        'r.source_channel',
        'o.daily_no as order_no',
        'r.overall_rating',
        'r.food_rating',
        'r.service_rating',
        'r.ambiance_rating',
        'r.waiter_rating',
        'r.comment',
        'r.responded_at',
        'u.full_name as waiter_name',
      );

    if (rows.length > EXPORT_LIMIT) {
      throw rtgError(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'RATING_EXPORT_TOO_LARGE',
        `More than ${EXPORT_LIMIT} ratings; narrow the date range or the branch.`,
      );
    }

    const header = [
      'date',
      'branch',
      'channel',
      'order_no',
      'overall',
      'food',
      'service',
      'ambiance',
      'waiter_score',
      'comment',
      'answered',
      ...(withStaff ? ['waiter'] : []),
    ];
    const lines = rows.map((r) =>
      [
        r.server_received_at,
        r.branch_name,
        r.source_channel,
        r.order_no,
        r.overall_rating,
        r.food_rating,
        r.service_rating,
        r.ambiance_rating,
        r.waiter_rating,
        r.comment,
        r.responded_at ? 'yes' : 'no',
        ...(withStaff ? [r.waiter_name] : []),
      ]
        .map(csvCell)
        .join(','),
    );

    return {
      filename: `ratings-${new Date().toISOString().slice(0, 10)}.csv`,
      csv: `\uFEFF${[header.join(','), ...lines].join('\r\n')}`,
    };
  }
}
