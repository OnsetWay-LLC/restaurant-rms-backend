import { Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';

import type { TipsQueryDto } from './dto/ops.dto';

const APP = 'app';

export interface TipRow {
  user_id: string;
  full_name: string;
  method: string;
  tips: string;
  payments: string;
}

/* B4: tips belong to the employee named on the payment. */
@Injectable()
export class TipsService {
  constructor(private readonly databaseService: DatabaseService) {}

  private db() {
    return this.databaseService.getConnection();
  }

  private async report(
    query: TipsQueryDto,
    userId: string | null,
    scope: DataScope,
  ) {
    assertBranchInScope(scope, query.branch_id);

    const q = this.db()('pos_payments as p')
      .withSchema(APP)
      .join('pos_orders as o', 'o.id', 'p.order_id')
      .join('sec_users as u', 'u.id', 'p.tip_user_id')
      .where('p.branch_id', query.branch_id)
      .where('p.status', 'completed')
      .where('p.tip_amount', '>', 0)
      .groupBy('u.id', 'u.full_name', 'p.method')
      .orderBy('u.full_name')
      .select<TipRow[]>(
        'u.id as user_id',
        'u.full_name',
        'p.method',
        this.db().raw('SUM(p.tip_amount)::numeric(18,3)::text as tips'),
        this.db().raw('COUNT(*)::text as payments'),
      );

    if (query.date_from) void q.where('o.business_date', '>=', query.date_from);
    if (query.date_to) void q.where('o.business_date', '<=', query.date_to);

    const only = userId ?? query.user_id;

    if (only) void q.where('p.tip_user_id', only);

    const rows = await q;
    const byUser = new Map<
      string,
      { user_id: string; full_name: string; total: number; by_method: TipRow[] }
    >();

    for (const row of rows) {
      const entry = byUser.get(row.user_id) ?? {
        user_id: row.user_id,
        full_name: row.full_name,
        total: 0,
        by_method: [],
      };

      entry.total += Number(row.tips);
      entry.by_method.push(row);
      byUser.set(row.user_id, entry);
    }

    const items = [...byUser.values()].map((e) => ({
      ...e,
      total: e.total.toFixed(3),
    }));

    const mode = await this.modeOf(query.branch_id);

    return {
      branch_id: query.branch_id,
      tip_mode: mode,
      pool_path: mode === 'shared_by_hours' ? '/api/v1/pos/tips/pool' : null,
      date_from: query.date_from ?? null,
      date_to: query.date_to ?? null,
      grand_total: items.reduce((s, e) => s + Number(e.total), 0).toFixed(3),
      items,
    };
  }

  private async modeOf(branchId: string): Promise<string> {
    const row = await this.db()('pos_branch_settings')
      .withSchema(APP)
      .where({ branch_id: branchId })
      .select<{ tip_mode: string }[]>('tip_mode')
      .first();

    return row?.tip_mode ?? 'individual';
  }

  /*
   * B4 shared mode: every tip of the branch in the period goes into one pool
   * that is divided by the hours each employee worked (att_daily_summaries
   * net_minutes, read through sec_users.employee_id). The division uses the
   * largest remainder in thousandths, so the shares add up exactly.
   */
  async pool(query: TipsQueryDto, scope: DataScope) {
    assertBranchInScope(scope, query.branch_id);

    const mode = await this.modeOf(query.branch_id);
    const today = new Date().toISOString().slice(0, 10);
    const from = query.date_from ?? today;
    const to = query.date_to ?? today;

    const totalRow = await this.db()('pos_payments as p')
      .withSchema(APP)
      .join('pos_orders as o', 'o.id', 'p.order_id')
      .where('p.branch_id', query.branch_id)
      .where('p.status', 'completed')
      .where('o.business_date', '>=', from)
      .where('o.business_date', '<=', to)
      .sum<{ sum: string | null }>('p.tip_amount as sum')
      .first();
    const total = new Decimal(totalRow?.sum ?? 0);
    const hours = await this.db().raw<{
      rows: { user_id: string; full_name: string; minutes: string }[];
    }>(
      `SELECT u.id AS user_id, u.full_name, SUM(d.net_minutes)::text AS minutes
         FROM ${APP}.att_daily_summaries d
         JOIN ${APP}.sec_users u ON u.employee_id = d.employee_id
        WHERE d.branch_id = ? AND d.work_date BETWEEN ?::date AND ?::date
          AND d.net_minutes > 0
        GROUP BY u.id, u.full_name
        ORDER BY u.full_name`,
      [query.branch_id, from, to],
    );
    const people = hours.rows;
    const minutes = people.reduce((s, r) => s + Number(r.minutes), 0);
    const units = total.mul(1000).toDecimalPlaces(0);
    let allocated = new Decimal(0);
    const items = people.map((r) => {
      const share = units
        .mul(Number(r.minutes))
        .div(minutes || 1)
        .floor();

      allocated = allocated.plus(share);

      return {
        user_id: r.user_id,
        full_name: r.full_name,
        minutes: Number(r.minutes),
        share_units: share,
        remainder: units
          .mul(Number(r.minutes))
          .div(minutes || 1)
          .minus(share),
      };
    });
    let left = minutes > 0 ? units.minus(allocated).toNumber() : 0;

    /* hand the leftover thousandths to the biggest remainders */
    [...items]
      .sort((a, b) => b.remainder.comparedTo(a.remainder))
      .forEach((item) => {
        if (left > 0) {
          item.share_units = item.share_units.plus(1);
          left -= 1;
        }
      });

    return {
      branch_id: query.branch_id,
      tip_mode: mode,
      date_from: from,
      date_to: to,
      pool_total: total.toFixed(3),
      total_minutes: minutes,
      unallocated: minutes > 0 ? '0.000' : total.toFixed(3),
      items: items.map((i) => ({
        user_id: i.user_id,
        full_name: i.full_name,
        minutes: i.minutes,
        share: i.share_units.div(1000).toFixed(3),
      })),
      note: 'Hours come from the attendance daily summaries; days without a summary are not counted.',
    };
  }

  forBranch(query: TipsQueryDto, scope: DataScope) {
    return this.report(query, null, scope);
  }

  mine(query: TipsQueryDto, user: AuthenticatedUserContext, scope: DataScope) {
    return this.report(query, user.claims.sub, scope);
  }
}
