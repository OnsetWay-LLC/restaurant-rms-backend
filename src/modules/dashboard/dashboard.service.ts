import { Injectable, UnprocessableEntityException } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import {
  applyBranchScope,
  assertBranchInScope,
} from '../../auth/authorization/data-scope';
import type { DataScope } from '../../auth/authorization/data-scope';
import { DatabaseService } from '../../database/database.service';

import type { DashboardQueryDto } from './dto/dashboard.dto';
import type {
  BranchComparisonRow,
  BranchSwitchData,
  CashVarianceKpi,
  DashboardBranch,
  DashboardFilter,
  DashboardSummary,
  LowStockKpi,
  OrdersKpi,
  PaymentMixRow,
  PendingApprovalsKpi,
  SalesByDay,
  SalesKpi,
  SalesTotals,
  TopItem,
} from './dashboard.types';

const APP = 'app';
const MAX_DAYS = 366;

const money = (value: string | number | null | undefined): string =>
  new Decimal(value ?? 0).toFixed(4);

/*
 * Dashboard KPIs (FR-DSH-001/002/003/005/006). Read only: every number is
 * computed from the POS / session / inventory tables on request, inside the
 * caller's branch scope. Amounts are strings with 4 decimals and are
 * always grouped by currency, because branches may use different ones.
 */
@Injectable()
export class DashboardService {
  constructor(private readonly databaseService: DatabaseService) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* ----------------------------- helpers ----------------------------- */

  filterOf(query: DashboardQueryDto, scope: DataScope): DashboardFilter {
    if (query.branch_id) {
      assertBranchInScope(scope, query.branch_id);
    }

    let from: string | null = query.from ?? null;
    let to: string | null = query.to ?? null;
    let period: DashboardFilter['period'] = 'range';

    if (query.date) {
      from = query.date;
      to = query.date;
      period = 'day';
    } else if (!from && !to) {
      period = 'today';
    } else {
      from = from ?? to;
      to = to ?? from;
    }

    if (from && to) {
      const days = (Date.parse(to) - Date.parse(from)) / 86400000;

      if (Number.isNaN(days) || days < 0) {
        throw new UnprocessableEntityException({
          code: 'DASHBOARD_RANGE_INVALID',
          message: 'from must be a valid date that is not after to.',
        });
      }

      if (days > MAX_DAYS) {
        throw new UnprocessableEntityException({
          code: 'DASHBOARD_RANGE_TOO_LONG',
          message: `The period cannot be longer than ${String(MAX_DAYS)} days.`,
        });
      }
    }

    return { branch_id: query.branch_id ?? null, range: { from, to }, period };
  }

  private scoped(
    q: Knex.QueryBuilder,
    column: string,
    filter: DashboardFilter,
    scope: DataScope,
  ): void {
    if (filter.branch_id) {
      void q.where(column, filter.branch_id);
    } else {
      applyBranchScope(q, column, scope);
    }
  }

  /* the branch alias `b` must be joined by the caller */
  private dated(
    q: Knex.QueryBuilder,
    column: string,
    filter: DashboardFilter,
  ): void {
    const { from, to } = filter.range;

    if (from) void q.where(column, '>=', from);
    if (to) void q.where(column, '<=', to);

    if (!from && !to) {
      void q.whereRaw(`${column} = (now() AT TIME ZONE b.timezone_code)::date`);
    }
  }

  private n(value: string | number | null | undefined): number {
    return Number(value ?? 0);
  }

  /* ------------------------------ sales ------------------------------ */

  async sales(filter: DashboardFilter, scope: DataScope): Promise<SalesKpi> {
    const db = this.db();

    const invoices = db('pos_invoices as i')
      .withSchema(APP)
      .join('branches as b', 'b.id', 'i.branch_id');

    this.scoped(invoices, 'i.branch_id', filter, scope);
    this.dated(invoices, 'i.business_date', filter);

    const refunds = db('pos_refunds as r')
      .withSchema(APP)
      .join('branches as b', 'b.id', 'r.branch_id')
      .where('r.status', 'completed');

    this.scoped(refunds, 'r.branch_id', filter, scope);
    this.dated(refunds, 'r.business_date', filter);

    const perDay = db('pos_invoices as i')
      .withSchema(APP)
      .join('branches as b', 'b.id', 'i.branch_id');

    this.scoped(perDay, 'i.branch_id', filter, scope);
    this.dated(perDay, 'i.business_date', filter);

    const [invoiceRows, refundRows, dayRows] = await Promise.all([
      invoices.groupBy('b.currency_code').select<
        {
          currency_code: string;
          invoices: string;
          subtotal: string;
          discount_total: string;
          service_charge: string;
          sales_tax: string;
          tip_total: string;
          grand_total: string;
        }[]
      >('b.currency_code', db.raw('count(*) as invoices'), db.raw('coalesce(sum(i.subtotal), 0) as subtotal'), db.raw('coalesce(sum(i.discount_total), 0) as discount_total'), db.raw('coalesce(sum(i.service_charge), 0) as service_charge'), db.raw('coalesce(sum(i.sales_tax), 0) as sales_tax'), db.raw('coalesce(sum(i.tip_total), 0) as tip_total'), db.raw('coalesce(sum(i.grand_total), 0) as grand_total')),
      refunds
        .groupBy('b.currency_code')
        .select<{ currency_code: string; refunds: string; amount: string }[]>(
          'b.currency_code',
          db.raw('count(*) as refunds'),
          db.raw('coalesce(sum(r.amount), 0) as amount'),
        ),
      perDay
        .groupBy('b.currency_code', 'i.business_date')
        .orderBy('i.business_date')
        .select<
          {
            currency_code: string;
            business_date: Date | string;
            invoices: string;
            grand_total: string;
          }[]
        >(
          'b.currency_code',
          'i.business_date',
          db.raw('count(*) as invoices'),
          db.raw('coalesce(sum(i.grand_total), 0) as grand_total'),
        ),
    ]);

    const refundBy = new Map(refundRows.map((row) => [row.currency_code, row]));
    const currencies = new Set([
      ...invoiceRows.map((row) => row.currency_code),
      ...refundRows.map((row) => row.currency_code),
    ]);
    const totals: SalesTotals[] = [];

    for (const currency of currencies) {
      const sales = invoiceRows.find((row) => row.currency_code === currency);
      const refund = refundBy.get(currency);
      const count = this.n(sales?.invoices);
      const gross = new Decimal(sales?.grand_total ?? 0);
      const refunded = new Decimal(refund?.amount ?? 0);

      totals.push({
        currency_code: currency,
        invoices: count,
        subtotal: money(sales?.subtotal),
        discount_total: money(sales?.discount_total),
        service_charge: money(sales?.service_charge),
        sales_tax: money(sales?.sales_tax),
        tip_total: money(sales?.tip_total),
        gross_sales: gross.toFixed(4),
        refunds_total: refunded.toFixed(4),
        refunds_count: this.n(refund?.refunds),
        net_sales: gross.minus(refunded).toFixed(4),
        avg_ticket: count > 0 ? gross.div(count).toFixed(4) : money(0),
      });
    }

    const by_day: SalesByDay[] = dayRows.map((row) => ({
      currency_code: row.currency_code,
      business_date:
        row.business_date instanceof Date
          ? row.business_date.toISOString().slice(0, 10)
          : String(row.business_date).slice(0, 10),
      invoices: this.n(row.invoices),
      gross_sales: money(row.grand_total),
    }));

    return { totals, by_day };
  }

  /* ------------------------------ orders ----------------------------- */

  async orders(filter: DashboardFilter, scope: DataScope): Promise<OrdersKpi> {
    const db = this.db();
    const build = (): Knex.QueryBuilder => {
      const q = db('pos_orders as o')
        .withSchema(APP)
        .join('branches as b', 'b.id', 'o.branch_id');

      this.scoped(q, 'o.branch_id', filter, scope);
      this.dated(q, 'o.business_date', filter);

      return q;
    };
    const open = db('pos_orders as o')
      .withSchema(APP)
      .whereIn('o.status', [
        'draft',
        'confirmed',
        'in_kitchen',
        'ready',
        'served',
        'parked',
      ]);

    this.scoped(open, 'o.branch_id', filter, scope);

    const [byStatus, byType, openRow] = await Promise.all([
      build()
        .groupBy('o.status')
        .select<{ key: string; count: string }[]>(
          'o.status as key',
          db.raw('count(*) as count'),
        ),
      build()
        .groupBy('o.order_type')
        .select<{ key: string; count: string }[]>(
          'o.order_type as key',
          db.raw('count(*) as count'),
        ),
      open.count<{ count: string }[]>({ count: '*' }).first(),
    ]);
    const toMap = (
      rows: { key: string; count: string }[],
    ): Record<string, number> => {
      const out: Record<string, number> = {};

      for (const row of rows) out[row.key] = this.n(row.count);

      return out;
    };
    const status = toMap(byStatus);

    return {
      total: Object.values(status).reduce((sum, value) => sum + value, 0),
      by_status: status,
      by_type: toMap(byType),
      open_now: this.n(openRow?.count),
    };
  }

  /* ---------------------------- top items ---------------------------- */

  async topItems(
    filter: DashboardFilter,
    scope: DataScope,
    limit: number,
  ): Promise<TopItem[]> {
    const db = this.db();
    const q = db('pos_order_lines as l')
      .withSchema(APP)
      .join('pos_orders as o', 'o.id', 'l.order_id')
      .join('branches as b', 'b.id', 'o.branch_id')
      .where('l.status', 'active')
      .whereIn('o.status', ['paid', 'closed']);

    this.scoped(q, 'o.branch_id', filter, scope);
    this.dated(q, 'o.business_date', filter);

    const rows = await q
      .groupBy('l.item_id', 'b.currency_code')
      .orderByRaw('sum(l.quantity) desc')
      .limit(limit)
      .select<
        {
          item_id: string;
          name: string;
          currency_code: string;
          quantity: string;
          revenue: string;
        }[]
      >(
        'l.item_id',
        db.raw('max(l.name) as name'),
        'b.currency_code',
        db.raw('coalesce(sum(l.quantity), 0) as quantity'),
        db.raw(
          'coalesce(sum(l.quantity * (l.unit_price + l.modifiers_total) - l.discount_amount), 0) as revenue',
        ),
      );

    return rows.map((row) => ({
      item_id: row.item_id,
      name: row.name,
      currency_code: row.currency_code,
      quantity: money(row.quantity),
      revenue: money(row.revenue),
    }));
  }

  /* --------------------------- payments mix -------------------------- */

  async paymentsMix(
    filter: DashboardFilter,
    scope: DataScope,
  ): Promise<PaymentMixRow[]> {
    const db = this.db();
    const q = db('pos_payments as p')
      .withSchema(APP)
      .join('pos_orders as o', 'o.id', 'p.order_id')
      .join('branches as b', 'b.id', 'p.branch_id')
      .where('p.status', 'completed');

    this.scoped(q, 'p.branch_id', filter, scope);
    this.dated(q, 'o.business_date', filter);

    const rows = await q
      .groupBy('b.currency_code', 'p.method')
      .orderBy([
        { column: 'b.currency_code' },
        { column: 'amount', order: 'desc' },
      ])
      .select<
        {
          currency_code: string;
          method: string;
          payments: string;
          amount: string;
        }[]
      >(
        'b.currency_code',
        'p.method',
        db.raw('count(*) as payments'),
        db.raw('coalesce(sum(p.amount), 0) as amount'),
      );
    const totalBy = new Map<string, Decimal>();

    for (const row of rows) {
      totalBy.set(
        row.currency_code,
        (totalBy.get(row.currency_code) ?? new Decimal(0)).plus(row.amount),
      );
    }

    return rows.map((row) => {
      const total = totalBy.get(row.currency_code) ?? new Decimal(0);

      return {
        currency_code: row.currency_code,
        method: row.method,
        payments: this.n(row.payments),
        amount: money(row.amount),
        share_percent: total.isZero()
          ? '0.00'
          : new Decimal(row.amount).div(total).times(100).toFixed(2),
      };
    });
  }

  /* -------------------------- cash variance -------------------------- */

  async cashVariance(
    filter: DashboardFilter,
    scope: DataScope,
  ): Promise<CashVarianceKpi> {
    const db = this.db();
    const build = (): Knex.QueryBuilder => {
      const q = db('ses_variances as v')
        .withSchema(APP)
        .join('ses_cash_sessions as cs', 'cs.id', 'v.cash_session_id')
        .join('ses_shifts as sh', 'sh.id', 'cs.shift_id')
        .join('branches as b', 'b.id', 'cs.branch_id');

      this.scoped(q, 'cs.branch_id', filter, scope);
      this.dated(q, 'sh.business_date', filter);

      return q;
    };

    const [totals, flagged] = await Promise.all([
      build().groupBy('cs.currency_code').select<
        {
          currency_code: string;
          sessions: string;
          flagged: string;
          net_variance: string;
          shortage: string;
          overage: string;
        }[]
      >('cs.currency_code', db.raw('count(*) as sessions'), db.raw("count(*) filter (where v.variance_status = 'flagged') as flagged"), db.raw('coalesce(sum(v.variance_amount), 0) as net_variance'), db.raw('coalesce(sum(v.variance_amount) filter (where v.variance_amount < 0), 0) as shortage'), db.raw('coalesce(sum(v.variance_amount) filter (where v.variance_amount > 0), 0) as overage')),
      build()
        .where('v.variance_status', 'flagged')
        .orderBy('sh.business_date', 'desc')
        .limit(10)
        .select<
          {
            cash_session_id: string;
            branch_id: string;
            business_date: Date | string;
            currency_code: string;
            variance_amount: string;
            variance_status: string;
          }[]
        >(
          'v.cash_session_id',
          'cs.branch_id',
          'sh.business_date',
          'cs.currency_code',
          'v.variance_amount',
          'v.variance_status',
        ),
    ]);

    return {
      totals: totals.map((row) => ({
        currency_code: row.currency_code,
        sessions: this.n(row.sessions),
        flagged: this.n(row.flagged),
        net_variance: money(row.net_variance),
        shortage: money(row.shortage),
        overage: money(row.overage),
      })),
      flagged_sessions: flagged.map((row) => ({
        cash_session_id: row.cash_session_id,
        branch_id: row.branch_id,
        business_date:
          row.business_date instanceof Date
            ? row.business_date.toISOString().slice(0, 10)
            : String(row.business_date).slice(0, 10),
        currency_code: row.currency_code,
        variance_amount: money(row.variance_amount),
        variance_status: row.variance_status,
      })),
    };
  }

  /* ----------------------------- low stock --------------------------- */

  async lowStock(
    filter: DashboardFilter,
    scope: DataScope,
    limit: number,
  ): Promise<LowStockKpi> {
    const db = this.db();
    const build = (): Knex.QueryBuilder => {
      const q = db('inv_reorder_alerts as a')
        .withSchema(APP)
        .join('inv_items as i', 'i.id', 'a.item_id')
        .leftJoin('branches as b', 'b.id', 'a.branch_id')
        .where('a.status', 'open');

      this.scoped(q, 'a.branch_id', filter, scope);

      return q;
    };
    const [rows, count] = await Promise.all([
      build()
        .orderByRaw('(a.reorder_level - a.current_qty) desc')
        .limit(limit)
        .select<
          {
            item_id: string;
            sku: string;
            name: string;
            branch_id: string | null;
            branch_name: string | null;
            current_qty: string;
            reorder_level: string;
            triggered_at: Date;
          }[]
        >(
          'a.item_id',
          'i.sku',
          'i.name',
          'a.branch_id',
          'b.name as branch_name',
          'a.current_qty',
          'a.reorder_level',
          'a.triggered_at',
        ),
      build().count<{ count: string }[]>({ count: '*' }).first(),
    ]);

    return {
      total: this.n(count?.count),
      items: rows.map((row) => ({
        ...row,
        current_qty: money(row.current_qty),
        reorder_level: money(row.reorder_level),
      })),
    };
  }

  /* -------------------------- pending approvals ---------------------- */

  async pendingApprovals(
    filter: DashboardFilter,
    scope: DataScope,
  ): Promise<PendingApprovalsKpi> {
    const db = this.db();

    const cash = db('ses_cash_movements as m')
      .withSchema(APP)
      .join('ses_cash_sessions as cs', 'cs.id', 'm.cash_session_id')
      .where('m.status', 'pending_approval');

    this.scoped(cash, 'cs.branch_id', filter, scope);

    const transfers = db('trf_transfers as t')
      .withSchema(APP)
      .where('t.status', 'pending_approval');

    this.scoped(transfers, 't.source_branch_id', filter, scope);

    const payroll = db('hr_payroll_runs as r')
      .withSchema(APP)
      .where('r.status', 'pending_approval');

    this.scoped(payroll, 'r.branch_id', filter, scope);

    /* journal entries carry no branch on the header: tenant-wide view only */
    const journals =
      scope.all_branches && !filter.branch_id
        ? db('acc_journal_entries as j')
            .withSchema(APP)
            .where('j.status', 'pending_approval')
        : null;

    const [c, t, p, j] = await Promise.all([
      cash.count<{ count: string }[]>({ count: '*' }).first(),
      transfers.count<{ count: string }[]>({ count: '*' }).first(),
      payroll.count<{ count: string }[]>({ count: '*' }).first(),
      journals
        ? journals.count<{ count: string }[]>({ count: '*' }).first()
        : Promise.resolve(undefined),
    ]);
    const items = [
      { type: 'cash_movement', count: this.n(c?.count) },
      { type: 'stock_transfer', count: this.n(t?.count) },
      { type: 'payroll_run', count: this.n(p?.count) },
      { type: 'journal_entry', count: this.n(j?.count) },
    ];

    return { total: items.reduce((sum, item) => sum + item.count, 0), items };
  }

  /* ------------------------ branches / comparison -------------------- */

  async branches(
    scope: DataScope,
    user: AuthenticatedUserContext,
  ): Promise<BranchSwitchData> {
    const q = this.db()('branches as b')
      .withSchema(APP)
      .select<DashboardBranch[]>(
        'b.id',
        'b.code',
        'b.name',
        'b.currency_code',
        'b.timezone_code',
      )
      .orderBy('b.name');

    applyBranchScope(q, 'b.id', scope);

    const branches = await q;

    return {
      branches,
      current_branch_id: user.claims.branch_id,
      all_branches_allowed: branches.length > 1,
    };
  }

  async branchComparison(
    filter: DashboardFilter,
    scope: DataScope,
  ): Promise<BranchComparisonRow[]> {
    const db = this.db();
    const all: DashboardFilter = { ...filter, branch_id: null };
    const sales = db('pos_invoices as i')
      .withSchema(APP)
      .join('branches as b', 'b.id', 'i.branch_id');

    this.scoped(sales, 'i.branch_id', all, scope);
    this.dated(sales, 'i.business_date', all);

    const refunds = db('pos_refunds as r')
      .withSchema(APP)
      .join('branches as b', 'b.id', 'r.branch_id')
      .where('r.status', 'completed');

    this.scoped(refunds, 'r.branch_id', all, scope);
    this.dated(refunds, 'r.business_date', all);

    const [saleRows, refundRows] = await Promise.all([
      sales.groupBy('b.id', 'b.code', 'b.name', 'b.currency_code').select<
        {
          branch_id: string;
          code: string;
          name: string;
          currency_code: string;
          invoices: string;
          grand_total: string;
        }[]
      >('b.id as branch_id', 'b.code', 'b.name', 'b.currency_code', db.raw('count(*) as invoices'), db.raw('coalesce(sum(i.grand_total), 0) as grand_total')),
      refunds
        .groupBy('r.branch_id')
        .select<{ branch_id: string; amount: string }[]>(
          'r.branch_id',
          db.raw('coalesce(sum(r.amount), 0) as amount'),
        ),
    ]);
    const refundBy = new Map(
      refundRows.map((row) => [row.branch_id, row.amount]),
    );

    return saleRows
      .map((row) => {
        const count = this.n(row.invoices);
        const gross = new Decimal(row.grand_total);
        const refunded = new Decimal(refundBy.get(row.branch_id) ?? 0);

        return {
          branch_id: row.branch_id,
          code: row.code,
          name: row.name,
          currency_code: row.currency_code,
          invoices: count,
          gross_sales: gross.toFixed(4),
          avg_ticket: count > 0 ? gross.div(count).toFixed(4) : money(0),
          refunds_total: refunded.toFixed(4),
          net_sales: gross.minus(refunded).toFixed(4),
        };
      })
      .sort((a, b) => new Decimal(b.net_sales).comparedTo(a.net_sales));
  }

  /* ------------------------------ summary ---------------------------- */

  async summary(
    filter: DashboardFilter,
    scope: DataScope,
    limit: number,
    withOperations: boolean,
  ): Promise<DashboardSummary> {
    const [
      sales,
      orders,
      topItems,
      paymentsMix,
      variance,
      lowStock,
      approvals,
    ] = await Promise.all([
      this.sales(filter, scope),
      this.orders(filter, scope),
      this.topItems(filter, scope, limit),
      this.paymentsMix(filter, scope),
      withOperations ? this.cashVariance(filter, scope) : Promise.resolve(null),
      withOperations
        ? this.lowStock(filter, scope, limit)
        : Promise.resolve(null),
      withOperations
        ? this.pendingApprovals(filter, scope)
        : Promise.resolve(null),
    ]);

    return {
      filter,
      generated_at: new Date().toISOString(),
      sales,
      orders,
      top_items: topItems,
      payments_mix: paymentsMix,
      cash_variance: variance,
      low_stock: lowStock,
      pending_approvals: approvals,
    };
  }
}
