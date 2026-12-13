import { Injectable, UnprocessableEntityException } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { PermissionGuard } from '../../../auth/guards/permission.guard';
import { DatabaseService } from '../../../database/database.service';
import { imageUrlColumn } from '../../menu/menu.repository';
import { forbidden, holds, resolveScope } from '../dashboard-access';
import {
  addDays,
  bucketAt,
  bucketCount,
  bucketKeys,
  daysBetween,
  granularityOf,
  isRealDate,
  monthOf,
  offsetOf,
  previousRange,
} from '../dashboard-dates';
import type { DayRange, Granularity } from '../dashboard-dates';
import { DashboardService } from '../dashboard.service';
import type { DashboardFilter } from '../dashboard.types';

import type { OverviewQueryDto } from './dto/overview.dto';

const APP = 'app';
const VIEW = 'dashboard.view';
const OPS = 'dashboard.operations.view';
const MAX_DAYS = 366;

interface Money {
  currency_code: string;
  amount: string;
}

interface Kpi<T> {
  current: T;
  previous: T | null;
  delta_percent: number | null;
  spark: number[];
}

interface CountShare {
  key: string;
  name: string | null;
  count: number;
  share: number;
  amount: Money[] | null;
}

interface BranchRow {
  id: string;
  name: string;
  currency_code: string;
  timezone_code: string;
}

interface Period {
  keys: string[];
  orders: number[];
  guests: number[];
  sales: Map<string, Decimal[]>;
  customers: number[];
  prepAvg: number[];
  prepCount: number[];
}

interface Flags {
  amounts: boolean;
  orders: boolean;
  tables: boolean;
  kds: boolean;
  crm: boolean;
  menu: boolean;
}

const CHANNEL_SQL = `CASE
  WHEN o.order_type = 'kiosk' OR o.source_channel = 'kiosk' THEN 'kiosk'
  WHEN o.source_channel IN ('web','app','online','direct','store') THEN 'online'
  WHEN o.order_type = 'drive_thru' THEN 'takeaway'
  WHEN o.order_type = 'qr_order' THEN 'dine_in'
  ELSE o.order_type END`;

const safeZone = (zone: string): string =>
  zone.replace(/[^A-Za-z0-9_/+-]/g, '');

const bucketSql = (
  ts: string,
  date: string,
  granularity: Granularity,
  zone = 'b.timezone_code',
): string => {
  if (granularity === 'hour') {
    return `to_char(${ts} at time zone ${zone}, 'YYYY-MM-DD"T"HH24')`;
  }

  return granularity === 'day'
    ? `to_char(${date}, 'YYYY-MM-DD')`
    : `to_char(${date}, 'YYYY-MM')`;
};

const round1 = (value: number): number => Math.round(value * 10) / 10;

const num = (value: string | number | null | undefined): number =>
  Number(value ?? 0);

/*
 * GET /dashboard/overview (D1). Everything is computed on request, inside the
 * caller's branch scope; amounts only for dashboard.view.
 */
@Injectable()
export class DashboardOverviewService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly dashboard: DashboardService,
    private readonly guard: PermissionGuard,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  async overview(
    query: OverviewQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<Record<string, unknown>> {
    const hasView = holds(user, VIEW);

    if (!hasView && !holds(user, OPS)) throw forbidden();

    const scope = resolveScope(this.guard, user, [VIEW, OPS]);

    if (query.branch_id) assertBranchInScope(scope, query.branch_id);

    const flags: Flags = {
      amounts: hasView,
      orders: holds(user, 'pos.order.view'),
      tables: holds(user, 'pos.table.view'),
      kds: holds(user, 'kds.ticket.view'),
      crm: holds(user, 'crm.customer.view'),
      menu: holds(user, 'mnu.item.view'),
    };
    const branches = await this.branchRows(query.branch_id ?? null, scope);
    const ids = branches.map((branch) => branch.id);
    const zone = safeZone(branches[0]?.timezone_code ?? 'UTC');
    const now = await this.localNow(zone);
    const range = this.rangeOf(query, now.date);
    const compare = ['yesterday', 'last_week', 'none'].includes(
      query.compare ?? '',
    )
      ? (query.compare as string)
      : 'previous_period';
    const previous = previousRange(range, compare);
    const granularity = granularityOf(range);
    const count = bucketCount(range, granularity);
    const filterOf = (r: DayRange): DashboardFilter => ({
      branch_id: query.branch_id ?? null,
      range: { from: r.from, to: r.to },
      period: 'range',
    });
    const comparison = !query.branch_id && branches.length >= 2;

    const [
      cur,
      prev,
      salesCur,
      salesPrev,
      channelsCur,
      channelsPrev,
      statuses,
      payments,
      categories,
      items,
      comparisonRows,
      busy,
      occupancy,
      ordersNow,
    ] = await Promise.all([
      this.period(range, granularity, count, ids, flags, zone),
      previous
        ? this.period(previous, granularity, count, ids, flags, zone)
        : Promise.resolve(null),
      this.dashboard.sales(filterOf(range), scope),
      previous
        ? this.dashboard.sales(filterOf(previous), scope)
        : Promise.resolve(null),
      this.channels(range, ids),
      previous ? this.channels(previous, ids) : Promise.resolve(null),
      this.statuses(range, ids),
      this.dashboard.paymentsMix(filterOf(range), scope),
      flags.menu ? this.categories(range, ids) : Promise.resolve(null),
      this.items(range, ids, flags.menu),
      comparison
        ? this.comparison(range, previous, ids, scope, branches)
        : Promise.resolve(null),
      flags.orders ? this.busyHours(now.date, ids) : Promise.resolve(null),
      flags.tables ? this.occupancy(ids) : Promise.resolve(null),
      this.dashboard.orders(filterOf(range), scope),
    ]);

    const money = (list: Money[]): Money[] | null =>
      flags.amounts ? list : null;
    const totalsOf = (
      sales: typeof salesCur | null,
      field: 'net_sales' | 'avg_ticket',
    ): Money[] | null =>
      sales
        ? sales.totals.map((row) => ({
            currency_code: row.currency_code,
            amount: row[field],
          }))
        : null;

    /* the main currency = the biggest net sales of the current period */
    const main =
      [...salesCur.totals].sort((a, b) =>
        new Decimal(b.net_sales).comparedTo(a.net_sales),
      )[0]?.currency_code ?? null;
    const mainAmount = (list: Money[] | null): Decimal | null => {
      const row = list?.find((entry) => entry.currency_code === main);

      return row ? new Decimal(row.amount) : null;
    };
    const idx = this.sparkIndexes(cur.keys, granularity, now);
    const tail = (values: number[]): number[] => idx.map((i) => values[i] ?? 0);
    const mainSeries = (period: Period): number[] =>
      main
        ? (period.sales.get(main) ?? []).map((value) => value.toNumber())
        : [];
    const salesSeries = mainSeries(cur);
    const ordersSeries = cur.orders;
    const net = totalsOf(salesCur, 'net_sales') ?? [];
    const netPrev = totalsOf(salesPrev, 'net_sales');
    const avg = totalsOf(salesCur, 'avg_ticket') ?? [];
    const avgPrev = totalsOf(salesPrev, 'avg_ticket');
    const ordersTotal = cur.orders.reduce((s, v) => s + v, 0);
    const ordersPrevTotal = prev
      ? prev.orders.reduce((s, v) => s + v, 0)
      : null;

    const kpis = {
      net_sales: flags.amounts
        ? {
            current: net,
            previous: netPrev,
            delta_percent: this.delta(mainAmount(net), mainAmount(netPrev)),
            spark: tail(salesSeries),
          }
        : null,
      avg_ticket: flags.amounts
        ? {
            current: avg,
            previous: avgPrev,
            delta_percent: this.delta(mainAmount(avg), mainAmount(avgPrev)),
            spark: tail(
              salesSeries.map((value, i) =>
                ordersSeries[i] > 0
                  ? Math.round((value / ordersSeries[i]) * 100) / 100
                  : 0,
              ),
            ),
          }
        : null,
      orders: this.kpi(ordersTotal, ordersPrevTotal, tail(ordersSeries)),
      guests: flags.orders
        ? this.kpi(
            cur.guests.reduce((s, v) => s + v, 0),
            prev ? prev.guests.reduce((s, v) => s + v, 0) : null,
            tail(cur.guests),
          )
        : null,
      new_customers: flags.crm
        ? this.kpi(
            cur.customers.reduce((s, v) => s + v, 0),
            prev ? prev.customers.reduce((s, v) => s + v, 0) : null,
            tail(cur.customers),
          )
        : null,
      table_occupancy: occupancy,
      avg_prep_minutes: flags.kds ? this.prepKpi(cur, prev, tail) : null,
      open_orders_now: ordersNow.open_now,
    };

    const offset = offsetOf(zone);
    const point = (
      key: string,
      period: Period,
      i: number,
    ): Record<string, unknown> => ({
      at: bucketAt(key, offset),
      orders: period.orders[i] ?? 0,
      sales: flags.amounts ? this.pointSales(period, i) : null,
    });
    const currentPoints = cur.keys.map((key, i) => point(key, cur, i));
    let peak: Record<string, unknown> | null = null;

    for (const [i, key] of cur.keys.entries()) {
      if (
        cur.orders[i] > 0 &&
        (!peak || cur.orders[i] > (peak.orders as number))
      ) {
        peak = point(key, cur, i);
      }
    }

    const trend = {
      granularity,
      current: currentPoints,
      previous:
        prev !== null ? prev.keys.map((key, i) => point(key, prev, i)) : null,
      peak,
    };

    const channelList = this.shares(channelsCur, flags.amounts, (key) => key);
    const categoryList = categories
      ? this.shares(categories, flags.amounts, (key) => key)
      : null;
    const statusList = this.shares(statuses, false, (key) => key);
    const paymentList = this.paymentShares(payments, flags.amounts);

    const branchComparison = comparisonRows
      ? this.comparisonOut(comparisonRows, flags.amounts)
      : null;

    const insights = this.insights({
      flags,
      range,
      kpis,
      trend,
      busy,
      items,
      categoryList,
      branchComparison,
      channelsCur,
      channelsPrev,
      compare,
      ordersTotal,
      ordersPrevTotal,
      mainNetDelta: this.delta(mainAmount(net), mainAmount(netPrev)),
    });

    return {
      generated_at: new Date().toISOString(),
      range: { from: range.from, to: range.to, compare },
      amounts_visible: flags.amounts,
      branches: branches.map((branch) => ({
        branch_id: branch.id,
        name: branch.name,
      })),
      kpis,
      trend,
      channels: channelList,
      categories: categoryList,
      order_status: statusList,
      payment_methods: paymentList,
      top_items: items.top.map((row) => ({
        item_id: row.item_id,
        name: row.name,
        image_url: row.image_url,
        quantity: row.quantity,
        revenue: money(row.revenue),
      })),
      bottom_items: items.bottom.map((row) => ({
        item_id: row.item_id,
        name: row.name,
        image_url: row.image_url,
        quantity: row.quantity,
        revenue: money(row.revenue),
      })),
      branch_comparison: branchComparison,
      busy_hours: busy,
      insights,
    };
  }

  /* ------------------------------ helpers ------------------------------ */

  private async branchRows(
    branchId: string | null,
    scope: DataScope,
  ): Promise<BranchRow[]> {
    const q = this.db()('branches as b')
      .withSchema(APP)
      .select<BranchRow[]>(
        'b.id',
        'b.name',
        'b.currency_code',
        'b.timezone_code',
      )
      .orderBy('b.name');

    if (branchId) {
      void q.where('b.id', branchId);
    } else if (!scope.all_branches) {
      void q.whereIn('b.id', scope.branch_ids);
    } else if (scope.excluded_branch_ids.length > 0) {
      void q.whereNotIn('b.id', scope.excluded_branch_ids);
    }

    return q;
  }

  private async localNow(
    zone: string,
  ): Promise<{ date: string; hour: number }> {
    const row = await this.db()
      .raw<{
        rows: { d: string; h: number }[];
      }>(
        `SELECT to_char(now() AT TIME ZONE '${zone}', 'YYYY-MM-DD') AS d,
                extract(hour FROM now() AT TIME ZONE '${zone}')::int AS h`,
      )
      .then((result) => result.rows[0]);

    return { date: row.d, hour: row.h };
  }

  private rangeOf(query: OverviewQueryDto, today: string): DayRange {
    let from = query.from ?? null;
    let to = query.to ?? null;

    for (const value of [from, to]) {
      if (value !== null && !isRealDate(value)) {
        throw new UnprocessableEntityException({
          code: 'DASHBOARD_RANGE_INVALID',
          message: 'from and to must be real days (YYYY-MM-DD).',
        });
      }
    }

    if (from === null && to === null) {
      from = today;
      to = today;
    } else {
      from = from ?? to;
      to = to ?? from;
    }

    let range: DayRange = { from: from as string, to: to as string };

    if (range.from > range.to) range = { from: range.to, to: range.from };

    if (daysBetween(range.from, range.to) > MAX_DAYS) {
      throw new UnprocessableEntityException({
        code: 'DASHBOARD_RANGE_TOO_LONG',
        message: `The period cannot be longer than ${String(MAX_DAYS)} days.`,
      });
    }

    return range;
  }

  private delta(
    current: Decimal | number | null,
    previous: Decimal | number | null,
  ): number | null {
    if (current === null || previous === null) return null;

    const cur = new Decimal(current);
    const prev = new Decimal(previous);

    if (prev.isZero()) return null;

    return round1(cur.minus(prev).div(prev.abs()).times(100).toNumber());
  }

  private kpi(
    current: number,
    previous: number | null,
    spark: number[],
  ): Kpi<number> {
    return {
      current,
      previous,
      delta_percent: this.delta(current, previous),
      spark,
    };
  }

  private prepKpi(
    cur: Period,
    prev: Period | null,
    tail: (values: number[]) => number[],
  ): Kpi<number> | null {
    const overall = (period: Period): number | null => {
      const n = period.prepCount.reduce((s, v) => s + v, 0);

      if (n === 0) return null;

      const sum = period.prepAvg.reduce(
        (s, v, i) => s + v * period.prepCount[i],
        0,
      );

      return round1(sum / n);
    };
    const current = overall(cur);

    if (current === null) return null;

    const previous = prev ? overall(prev) : null;

    return {
      current,
      previous,
      delta_percent: this.delta(current, previous),
      spark: tail(cur.prepAvg.map((v) => round1(v))),
    };
  }

  /* indexes of the last 7 points that have already started */
  private sparkIndexes(
    keys: string[],
    granularity: Granularity,
    now: { date: string; hour: number },
  ): number[] {
    const nowKey =
      granularity === 'hour'
        ? `${now.date}T${String(now.hour).padStart(2, '0')}`
        : granularity === 'day'
          ? now.date
          : monthOf(now.date);
    const started = keys
      .map((key, i) => ({ key, i }))
      .filter((entry) => entry.key <= nowKey)
      .map((entry) => entry.i);

    return started.slice(-7);
  }

  private pointSales(period: Period, i: number): Money[] {
    const out: Money[] = [];

    for (const [currency, values] of period.sales) {
      const value = values[i];

      if (value && !value.isZero()) {
        out.push({ currency_code: currency, amount: value.toFixed(4) });
      }
    }

    return out;
  }

  /* ------------------------------- period ------------------------------ */

  private baseOrders(
    range: DayRange,
    ids: string[],
    excludeCancelled: boolean,
  ): Knex.QueryBuilder {
    const q = this.db()('pos_orders as o')
      .withSchema(APP)
      .join('branches as b', 'b.id', 'o.branch_id')
      .whereIn('o.branch_id', ids)
      .whereBetween('o.business_date', [range.from, range.to])
      .whereNot('o.status', 'merged')
      .whereNull('o.merged_into_order_id');

    if (excludeCancelled)
      void q.whereNotIn('o.status', ['cancelled', 'voided']);

    return q;
  }

  private async period(
    range: DayRange,
    granularity: Granularity,
    count: number,
    ids: string[],
    flags: Flags,
    zone: string,
  ): Promise<Period> {
    const db = this.db();
    const keys = bucketKeys(range.from, granularity, count);
    const index = new Map(keys.map((key, i) => [key, i]));
    const zeros = (): number[] => keys.map(() => 0);
    const out: Period = {
      keys,
      orders: zeros(),
      guests: zeros(),
      sales: new Map(),
      customers: zeros(),
      prepAvg: zeros(),
      prepCount: zeros(),
    };

    const ordersQ = this.baseOrders(range, ids, false)
      .groupByRaw('1')
      .select<{ bucket: string; orders: string; guests: string }[]>(
        db.raw(
          `${bucketSql('o.created_at', 'o.business_date', granularity)} AS bucket`,
        ),
        db.raw('count(*) AS orders'),
        db.raw('coalesce(sum(o.guests), 0) AS guests'),
      );

    const invoicesQ = db('pos_invoices as i')
      .withSchema(APP)
      .join('branches as b', 'b.id', 'i.branch_id')
      .whereIn('i.branch_id', ids)
      .whereBetween('i.business_date', [range.from, range.to])
      .groupByRaw('1, 2')
      .select<{ bucket: string; currency_code: string; gross: string }[]>(
        db.raw(
          `${bucketSql('i.issued_at', 'i.business_date', granularity)} AS bucket`,
        ),
        'b.currency_code',
        db.raw('coalesce(sum(i.grand_total), 0) AS gross'),
      );

    const refundsQ = db('pos_refunds as r')
      .withSchema(APP)
      .join('branches as b', 'b.id', 'r.branch_id')
      .where('r.status', 'completed')
      .whereIn('r.branch_id', ids)
      .whereBetween('r.business_date', [range.from, range.to])
      .groupByRaw('1, 2')
      .select<{ bucket: string; currency_code: string; amount: string }[]>(
        db.raw(
          `${bucketSql('r.created_at', 'r.business_date', granularity)} AS bucket`,
        ),
        'b.currency_code',
        db.raw('coalesce(sum(r.amount), 0) AS amount'),
      );

    const local = `(c.created_at AT TIME ZONE '${zone}')`;
    const customersQ = flags.crm
      ? db('crm_customers as c')
          .withSchema(APP)
          .whereNull('c.anonymized_at')
          .whereNull('c.merged_into')
          .whereRaw(`${local}::date BETWEEN ? AND ?`, [range.from, range.to])
          .groupByRaw('1')
          .select<{ bucket: string; n: string }[]>(
            db.raw(
              `${bucketSql('c.created_at', `${local}::date`, granularity, `'${zone}'`)} AS bucket`,
            ),
            db.raw('count(*) AS n'),
          )
      : Promise.resolve([] as { bucket: string; n: string }[]);

    const done = 'coalesce(i.ready_at, i.bumped_at)';
    const prepQ = flags.kds
      ? db('kds_ticket_items as i')
          .withSchema(APP)
          .join('kds_tickets as t', 't.id', 'i.ticket_id')
          .join('branches as b', 'b.id', 't.branch_id')
          .whereIn('t.branch_id', ids)
          .whereIn('i.status', ['ready', 'bumped'])
          .whereNotNull('t.fired_at')
          .whereRaw(`${done} IS NOT NULL`)
          .whereRaw(
            `(${done} AT TIME ZONE b.timezone_code)::date BETWEEN ? AND ?`,
            [range.from, range.to],
          )
          .groupByRaw('1')
          .select<{ bucket: string; avg_min: string; n: string }[]>(
            db.raw(
              `${bucketSql(done, `(${done} AT TIME ZONE b.timezone_code)::date`, granularity)} AS bucket`,
            ),
            db.raw(
              `avg(extract(epoch FROM (${done} - t.fired_at)) / 60) AS avg_min`,
            ),
            db.raw('count(*) AS n'),
          )
      : Promise.resolve([] as { bucket: string; avg_min: string; n: string }[]);

    const [orders, invoices, refunds, customers, prep] = await Promise.all([
      ordersQ,
      invoicesQ,
      refundsQ,
      customersQ,
      prepQ,
    ]);

    for (const row of orders) {
      const i = index.get(row.bucket);

      if (i === undefined) continue;

      out.orders[i] = num(row.orders);
      out.guests[i] = num(row.guests);
    }

    const series = (currency: string): Decimal[] => {
      let list = out.sales.get(currency);

      if (!list) {
        list = keys.map(() => new Decimal(0));
        out.sales.set(currency, list);
      }

      return list;
    };

    for (const row of invoices) {
      const i = index.get(row.bucket);

      if (i !== undefined) {
        series(row.currency_code)[i] = series(row.currency_code)[i].plus(
          row.gross,
        );
      }
    }

    for (const row of refunds) {
      const i = index.get(row.bucket);

      if (i !== undefined) {
        series(row.currency_code)[i] = series(row.currency_code)[i].minus(
          row.amount,
        );
      }
    }

    for (const row of customers) {
      const i = index.get(row.bucket);

      if (i !== undefined) out.customers[i] = num(row.n);
    }

    for (const row of prep) {
      const i = index.get(row.bucket);

      if (i !== undefined) {
        out.prepAvg[i] = num(row.avg_min);
        out.prepCount[i] = num(row.n);
      }
    }

    return out;
  }

  /* --------------------------- breakdown queries ----------------------- */

  private async channels(
    range: DayRange,
    ids: string[],
  ): Promise<Map<string, ShareAcc>> {
    const db = this.db();
    const rows = await this.baseOrders(range, ids, true)
      .groupByRaw('1, 2')
      .select<
        { key: string; currency_code: string; n: string; amount: string }[]
      >(
        db.raw(`${CHANNEL_SQL} AS key`),
        'b.currency_code',
        db.raw('count(*) AS n'),
        db.raw(
          "coalesce(sum(CASE WHEN o.status IN ('paid','closed') THEN coalesce(o.payable_total, 0) ELSE 0 END), 0) AS amount",
        ),
      );
    const out = new Map<string, ShareAcc>();

    for (const row of rows) {
      addShare(out, row.key, null, num(row.n), row.currency_code, row.amount);
    }

    return out;
  }

  private async statuses(
    range: DayRange,
    ids: string[],
  ): Promise<Map<string, ShareAcc>> {
    const rows = await this.baseOrders(range, ids, false)
      .groupBy('o.status')
      .select<{ key: string; n: string }[]>(
        'o.status as key',
        this.db().raw('count(*) AS n'),
      );
    const out = new Map<string, ShareAcc>();

    for (const row of rows) {
      addShare(out, row.key, null, num(row.n), null, '0');
    }

    return out;
  }

  private async categories(
    range: DayRange,
    ids: string[],
  ): Promise<Map<string, ShareAcc>> {
    const db = this.db();
    const rows = await db('pos_order_lines as l')
      .withSchema(APP)
      .join('pos_orders as o', 'o.id', 'l.order_id')
      .join('branches as b', 'b.id', 'o.branch_id')
      .join('mnu_items as mi', 'mi.id', 'l.item_id')
      .join('mnu_categories as mc', 'mc.id', 'mi.category_id')
      .where('l.status', 'active')
      .whereIn('o.status', ['paid', 'closed'])
      .whereIn('o.branch_id', ids)
      .whereBetween('o.business_date', [range.from, range.to])
      .whereNull('o.merged_into_order_id')
      .groupBy('mc.id', 'mc.name', 'b.currency_code')
      .select<
        {
          id: string;
          name: string;
          currency_code: string;
          qty: string;
          revenue: string;
        }[]
      >(
        'mc.id',
        'mc.name',
        'b.currency_code',
        db.raw('coalesce(sum(l.quantity), 0) AS qty'),
        db.raw(
          'coalesce(sum(l.quantity * (l.unit_price + l.modifiers_total) - l.discount_amount), 0) AS revenue',
        ),
      );
    const out = new Map<string, ShareAcc>();

    for (const row of rows) {
      addShare(
        out,
        row.id,
        row.name,
        Math.round(num(row.qty)),
        row.currency_code,
        row.revenue,
      );
    }

    return out;
  }

  private async items(
    range: DayRange,
    ids: string[],
    withImages: boolean,
  ): Promise<ItemsOut> {
    const db = this.db();
    const sold = await db('pos_order_lines as l')
      .withSchema(APP)
      .join('pos_orders as o', 'o.id', 'l.order_id')
      .join('branches as b', 'b.id', 'o.branch_id')
      .where('l.status', 'active')
      .whereIn('o.status', ['paid', 'closed'])
      .whereIn('o.branch_id', ids)
      .whereBetween('o.business_date', [range.from, range.to])
      .whereNull('o.merged_into_order_id')
      .groupBy('l.item_id', 'b.currency_code')
      .select<
        {
          item_id: string;
          name: string;
          currency_code: string;
          qty: string;
          revenue: string;
        }[]
      >(
        'l.item_id',
        db.raw('max(l.name) AS name'),
        'b.currency_code',
        db.raw('coalesce(sum(l.quantity), 0) AS qty'),
        db.raw(
          'coalesce(sum(l.quantity * (l.unit_price + l.modifiers_total) - l.discount_amount), 0) AS revenue',
        ),
      );
    const byItem = new Map<
      string,
      { name: string; qty: Decimal; revenue: Money[] }
    >();

    for (const row of sold) {
      const entry = byItem.get(row.item_id) ?? {
        name: row.name,
        qty: new Decimal(0),
        revenue: [],
      };

      entry.qty = entry.qty.plus(row.qty);
      entry.revenue.push({
        currency_code: row.currency_code,
        amount: new Decimal(row.revenue).toFixed(4),
      });
      byItem.set(row.item_id, entry);
    }

    const ranked = [...byItem.entries()].sort(
      (a, b) =>
        b[1].qty.comparedTo(a[1].qty) || a[1].name.localeCompare(b[1].name),
    );
    const topIds = ranked.slice(0, 5).map(([id]) => id);
    const active = await db('mnu_items as i')
      .withSchema(APP)
      .where('i.status', 'active')
      .whereNull('i.archived_at')
      .where((builder) => {
        void builder.whereNull('i.branch_id').orWhereIn('i.branch_id', ids);
      })
      .select<{ id: string; name: string; image_url: string | null }[]>(
        'i.id',
        'i.name',
        imageUrlColumn(db, 'i'),
      );
    const images = new Map(active.map((row) => [row.id, row.image_url]));
    const missingTop = topIds.filter((id) => !images.has(id));

    if (missingTop.length > 0) {
      const rows = await db('mnu_items as i')
        .withSchema(APP)
        .whereIn('i.id', missingTop)
        .select<{ id: string; image_url: string | null }[]>(
          'i.id',
          imageUrlColumn(db, 'i'),
        );

      for (const row of rows) images.set(row.id, row.image_url);
    }

    const image = (id: string): string | null =>
      withImages ? (images.get(id) ?? null) : null;
    const quantity = (value: Decimal): number => Number(value.toFixed(2));
    const top: RankedOut[] = ranked.slice(0, 5).map(([id, entry]) => ({
      item_id: id,
      name: entry.name,
      image_url: image(id),
      quantity: quantity(entry.qty),
      revenue: entry.revenue,
    }));

    /* never sold first (A-Z), then the slowest of the rest */
    const unsold = active
      .filter((row) => !byItem.has(row.id))
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, 5);
    const bottom: RankedOut[] = unsold.map((row) => ({
      item_id: row.id,
      name: row.name,
      image_url: image(row.id),
      quantity: 0,
      revenue: [],
    }));

    if (bottom.length < 5) {
      const slow = ranked
        .filter(([id]) => !topIds.includes(id))
        .sort((a, b) => a[1].qty.comparedTo(b[1].qty))
        .slice(0, 5 - bottom.length);

      for (const [id, entry] of slow) {
        bottom.push({
          item_id: id,
          name: entry.name,
          image_url: image(id),
          quantity: quantity(entry.qty),
          revenue: entry.revenue,
        });
      }
    }

    return { top, bottom };
  }

  private async comparison(
    range: DayRange,
    previous: DayRange | null,
    ids: string[],
    scope: DataScope,
    branches: BranchRow[],
  ): Promise<ComparisonRow[]> {
    const db = this.db();
    const filter = (r: DayRange): DashboardFilter => ({
      branch_id: null,
      range: { from: r.from, to: r.to },
      period: 'range',
    });
    const counts = async (r: DayRange): Promise<Map<string, number>> => {
      const rows = await this.baseOrders(r, ids, false)
        .groupBy('o.branch_id')
        .select<{ branch_id: string; n: string }[]>(
          'o.branch_id',
          db.raw('count(*) AS n'),
        );

      return new Map(rows.map((row) => [row.branch_id, num(row.n)]));
    };
    const [curSales, prevSales, curOrders, prevOrders] = await Promise.all([
      this.dashboard.branchComparison(filter(range), scope),
      previous
        ? this.dashboard.branchComparison(filter(previous), scope)
        : Promise.resolve(null),
      counts(range),
      previous ? counts(previous) : Promise.resolve(null),
    ]);
    const curBy = new Map(curSales.map((row) => [row.branch_id, row]));
    const prevBy = new Map(
      (prevSales ?? []).map((row) => [row.branch_id, row]),
    );

    return branches
      .map((branch) => {
        const row = curBy.get(branch.id);

        return {
          branch_id: branch.id,
          name: branch.name,
          currency_code: branch.currency_code,
          orders: curOrders.get(branch.id) ?? 0,
          prev_orders: prevOrders ? (prevOrders.get(branch.id) ?? 0) : null,
          net: new Decimal(row?.net_sales ?? 0),
          prev_net: prevSales
            ? new Decimal(prevBy.get(branch.id)?.net_sales ?? 0)
            : null,
          avg: new Decimal(row?.avg_ticket ?? 0),
        };
      })
      .sort((a, b) => b.orders - a.orders);
  }

  private comparisonOut(
    rows: ComparisonRow[],
    amounts: boolean,
  ): Record<string, unknown>[] {
    return rows.map((row) => ({
      branch_id: row.branch_id,
      name: row.name,
      orders: row.orders,
      net_sales: amounts
        ? [{ currency_code: row.currency_code, amount: row.net.toFixed(4) }]
        : null,
      avg_ticket: amounts
        ? [{ currency_code: row.currency_code, amount: row.avg.toFixed(4) }]
        : null,
      delta_percent: amounts
        ? this.delta(row.net, row.prev_net)
        : this.delta(row.orders, row.prev_orders),
    }));
  }

  private async busyHours(today: string, ids: string[]): Promise<number[][]> {
    const db = this.db();
    const rows = await db('pos_orders as o')
      .withSchema(APP)
      .join('branches as b', 'b.id', 'o.branch_id')
      .whereIn('o.branch_id', ids)
      .whereBetween('o.business_date', [addDays(today, -27), today])
      .whereNot('o.status', 'merged')
      .whereNull('o.merged_into_order_id')
      .groupByRaw('1, 2')
      .select<{ dow: number; hour: number; n: string }[]>(
        db.raw('extract(dow FROM o.business_date)::int AS dow'),
        db.raw(
          'extract(hour FROM (o.created_at AT TIME ZONE b.timezone_code))::int AS hour',
        ),
        db.raw('count(*) AS n'),
      );
    const grid = Array.from({ length: 7 }, () =>
      Array.from({ length: 24 }, () => 0),
    );

    for (const row of rows) grid[row.dow][row.hour] += num(row.n);

    return grid;
  }

  private async occupancy(ids: string[]): Promise<number | null> {
    const db = this.db();
    const row = await db('tbl_tables as t')
      .withSchema(APP)
      .whereIn('t.branch_id', ids)
      .where('t.is_active', true)
      .whereNull('t.merged_into')
      .first<{ total: string; busy: string }>(
        db.raw('count(*) AS total'),
        db.raw(
          `count(*) FILTER (WHERE t.status = 'occupied' OR EXISTS (
             SELECT 1 FROM app.pos_orders o
             WHERE o.table_id = t.id
               AND o.status IN ('draft','confirmed','in_kitchen','ready','served','parked')
           )) AS busy`,
        ),
      );
    const total = num(row?.total);

    return total === 0 ? null : round1((num(row?.busy) / total) * 100);
  }

  /* ----------------------------- shaping ------------------------------- */

  private shares(
    map: Map<string, ShareAcc>,
    amounts: boolean,
    keyOf: (key: string) => string,
  ): CountShare[] {
    const list = [...map.entries()].filter(([, acc]) => acc.count > 0);
    const total = list.reduce((sum, [, acc]) => sum + acc.count, 0);

    return list
      .sort((a, b) => b[1].count - a[1].count)
      .map(([key, acc]) => ({
        key: keyOf(key),
        name: acc.name,
        count: acc.count,
        share: total > 0 ? round1((acc.count / total) * 100) : 0,
        amount: amounts
          ? [...acc.amounts.entries()].map(([currency, value]) => ({
              currency_code: currency,
              amount: value.toFixed(4),
            }))
          : null,
      }));
  }

  private paymentShares(
    rows: {
      currency_code: string;
      method: string;
      payments: number;
      amount: string;
    }[],
    amounts: boolean,
  ): CountShare[] {
    const map = new Map<string, ShareAcc>();

    for (const row of rows) {
      addShare(
        map,
        row.method,
        null,
        row.payments,
        row.currency_code,
        row.amount,
      );
    }

    return this.shares(map, amounts, (key) => key);
  }

  private insights(input: {
    flags: Flags;
    range: DayRange;
    kpis: Record<string, unknown>;
    trend: { peak: Record<string, unknown> | null };
    busy: number[][] | null;
    items: ItemsOut;
    categoryList: CountShare[] | null;
    branchComparison: Record<string, unknown>[] | null;
    channelsCur: Map<string, ShareAcc>;
    channelsPrev: Map<string, ShareAcc> | null;
    compare: string;
    ordersTotal: number;
    ordersPrevTotal: number | null;
    mainNetDelta: number | null;
  }): Record<string, unknown>[] {
    const out: Record<string, unknown>[] = [];
    const tone = (value: number): string =>
      value > 0 ? 'positive' : value < 0 ? 'negative' : 'neutral';

    if (input.flags.amounts && input.mainNetDelta !== null) {
      out.push({
        kind: 'sales_change',
        params: { metric: 'net_sales', percent: input.mainNetDelta },
        tone: tone(input.mainNetDelta),
      });
    } else {
      const percent = this.delta(input.ordersTotal, input.ordersPrevTotal);

      if (percent !== null) {
        out.push({
          kind: 'sales_change',
          params: { metric: 'orders', percent },
          tone: tone(percent),
        });
      }
    }

    let peak: { hour: number; orders: number } | null = null;

    if (daysBetween(input.range.from, input.range.to) === 1) {
      if (input.trend.peak) {
        const at = String(input.trend.peak.at);

        peak = {
          hour: Number(at.slice(11, 13)),
          orders: input.trend.peak.orders as number,
        };
      }
    } else if (input.busy) {
      const sums = Array.from({ length: 24 }, (_, hour) =>
        input.busy ? input.busy.reduce((s, day) => s + day[hour], 0) : 0,
      );
      const max = Math.max(...sums);

      if (max > 0) peak = { hour: sums.indexOf(max), orders: max };
    }

    if (peak) out.push({ kind: 'peak_hour', params: peak, tone: 'neutral' });

    const best = input.items.top.find((row) => row.quantity > 0);

    if (best) {
      out.push({
        kind: 'best_seller',
        params: { name: best.name, item: best.name, quantity: best.quantity },
        tone: 'positive',
      });
    }

    const category = input.categoryList?.find((row) => row.name);

    if (category) {
      out.push({
        kind: 'top_category',
        params: {
          name: category.name,
          category: category.name,
          share: category.share,
        },
        tone: 'neutral',
      });
    }

    const firstBranch = input.branchComparison?.[0];

    if (firstBranch && (firstBranch.orders as number) > 0) {
      const total = input.branchComparison?.reduce(
        (sum, row) => sum + (row.orders as number),
        0,
      );

      out.push({
        kind: 'top_branch',
        params: {
          name: firstBranch.name,
          branch: firstBranch.name,
          share: total
            ? round1(((firstBranch.orders as number) / total) * 100)
            : 0,
        },
        tone: 'positive',
      });
    }

    if (input.channelsPrev && input.compare !== 'none') {
      let grow: { channel: string; percent: number; gain: number } | null =
        null;

      for (const [key, acc] of input.channelsCur) {
        const before = input.channelsPrev.get(key)?.count ?? 0;
        const gain = acc.count - before;

        if (gain > 0 && (!grow || gain > grow.gain)) {
          grow = {
            channel: key,
            percent: before > 0 ? round1((gain / before) * 100) : 100,
            gain,
          };
        }
      }

      if (grow) {
        out.push({
          kind: 'growing_channel',
          params: { channel: grow.channel, percent: grow.percent },
          tone: 'positive',
        });
      }
    }

    const slow = input.items.bottom[0];

    if (slow) {
      out.push({
        kind: 'slow_item',
        params: { name: slow.name, item: slow.name, quantity: slow.quantity },
        tone: 'negative',
      });
    }

    return out;
  }
}

/* --------------------------- module-level helpers ------------------------ */

interface ShareAcc {
  name: string | null;
  count: number;
  amounts: Map<string, Decimal>;
}

interface RankedOut {
  item_id: string;
  name: string;
  image_url: string | null;
  quantity: number;
  revenue: Money[];
}

interface ItemsOut {
  top: RankedOut[];
  bottom: RankedOut[];
}

interface ComparisonRow {
  branch_id: string;
  name: string;
  currency_code: string;
  orders: number;
  prev_orders: number | null;
  net: Decimal;
  prev_net: Decimal | null;
  avg: Decimal;
}

function addShare(
  map: Map<string, ShareAcc>,
  key: string,
  name: string | null,
  count: number,
  currency: string | null,
  amount: string,
): void {
  const acc: ShareAcc = map.get(key) ?? {
    name,
    count: 0,
    amounts: new Map<string, Decimal>(),
  };

  acc.count += count;

  if (currency && !new Decimal(amount).isZero()) {
    acc.amounts.set(
      currency,
      (acc.amounts.get(currency) ?? new Decimal(0)).plus(amount),
    );
  }

  map.set(key, acc);
}
