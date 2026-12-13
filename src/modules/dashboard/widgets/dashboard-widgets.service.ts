import {
  Injectable,
  NotFoundException,
  NotImplementedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import {
  assertBranchInScope,
  isBranchInScope,
} from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { PermissionGuard } from '../../../auth/guards/permission.guard';
import { DatabaseService } from '../../../database/database.service';
import { BookAccessService } from '../../accounting/books/book-access.service';
import { BooksService } from '../../accounting/books/books.service';
import { PartyLedgerService } from '../../accounting/party-ledger/party-ledger.service';
import { FinancialStatementsService } from '../../accounting/reports/financial-statements.service';
import {
  addDays,
  addMonths,
  daysBetween,
  daysInMonth,
  isRealDate,
  monthOf,
} from '../dashboard-dates';
import { forbidden, holds, resolveScope } from '../dashboard-access';
import { DashboardService } from '../dashboard.service';

import type { WidgetQueryDto } from './dto/widget.dto';

const APP = 'app';
const OPS = 'dashboard.operations.view';
const VIEW = 'dashboard.view';

export const WIDGET_ACCESS: Record<string, string[]> = {
  'ops-now': [
    OPS,
    VIEW,
    'pos.order.view',
    'pos.table.view',
    'ses.session.view',
  ],
  'bookings-today': ['drc.reservation.manage', 'drc.reservation.view'],
  kitchen: ['kds.ticket.view', OPS],
  inventory: [
    'inv.reorder_alert.view',
    'inv.batch.view',
    'inv.count.update',
    'inv.count.approve',
    'trf.transfer_request.view',
    'qlt.waste_log.view',
  ],
  purchasing: [
    'pur.request.view',
    'pur.order.view',
    'pur.invoice.view',
    'pur.receipt.view',
  ],
  finance: [
    'acc.trial-balance.view',
    'acc.general-ledger.view',
    'acc.journal-entry.view',
    'acc.chart-of-accounts.view',
    'bnk.bank_account.view',
    'chq.check.view',
  ],
  staff: [
    'att.summary.view',
    'att.check_in.view',
    'att.shift.view',
    'att.leave_ledger.view',
    'att.correction.approve',
  ],
  customers: ['crm.customer.view', 'loy.reports', 'promotion.view'],
};

export interface BranchRow {
  id: string;
  name: string;
  currency_code: string;
  timezone_code: string;
}

export interface WidgetCtx {
  user: AuthenticatedUserContext;
  query: WidgetQueryDto;
  branchId: string | null;
  /* the part's own scope (branches of the codes that open it) */
  branches: BranchRow[];
  zone: string;
  today: string;
  hour: number;
  /* the part's scope reaches every branch (and so the management warehouses) */
  allBranches: boolean;
}

const CHANNEL_SQL = `CASE
  WHEN o.order_type = 'kiosk' OR o.source_channel = 'kiosk' THEN 'kiosk'
  WHEN o.source_channel IN ('web','app','online','direct','store') THEN 'online'
  WHEN o.order_type = 'drive_thru' THEN 'takeaway'
  WHEN o.order_type = 'qr_order' THEN 'dine_in'
  ELSE o.order_type END`;

const CHANNELS = ['dine_in', 'takeaway', 'delivery', 'online', 'kiosk'];
const OPEN = ['draft', 'confirmed', 'in_kitchen', 'ready', 'served', 'parked'];

export const safeZone = (zone: string): string =>
  zone.replace(/[^A-Za-z0-9_/+-]/g, '');

const n = (value: string | number | null | undefined): number =>
  Number(value ?? 0);

/*
 * GET /dashboard/widgets/:key (D2). One box per call; every part of the box
 * has its own permission and answers null when the caller may not see it.
 */
@Injectable()
export class DashboardWidgetsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly dashboard: DashboardService,
    private readonly guard: PermissionGuard,
    private readonly books: BooksService,
    private readonly bookAccess: BookAccessService,
    private readonly statements: FinancialStatementsService,
    private readonly parties: PartyLedgerService,
  ) {}

  db(): Knex {
    return this.databaseService.getConnection();
  }

  async widget(
    key: string,
    query: WidgetQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<{ key: string; generated_at: string; data: unknown }> {
    const access = WIDGET_ACCESS[key];

    if (!access) {
      throw new NotFoundException({
        code: 'DASHBOARD_WIDGET_NOT_FOUND',
        message: `Unknown dashboard box '${key}'.`,
      });
    }

    const held = access.filter((code) => holds(user, code));

    if (held.length === 0) throw forbidden();

    const union = resolveScope(this.guard, user, held);

    if (query.branch_id) assertBranchInScope(union, query.branch_id);

    const parts: Parts = { user, query, branchId: query.branch_id ?? null };
    let data: Record<string, unknown>;

    if (key === 'ops-now') data = await this.opsNow(parts);
    else if (key === 'bookings-today') data = await this.bookingsToday(parts);
    else if (key === 'kitchen') data = await this.kitchen(parts);
    else if (key === 'inventory') data = await this.inventory(parts);
    else if (key === 'purchasing') data = await this.purchasing(parts);
    else if (key === 'finance') data = await this.finance(parts);
    else if (key === 'staff') data = await this.staff(parts);
    else if (key === 'customers') data = await this.customers(parts);
    else {
      throw new NotImplementedException({
        code: 'DASHBOARD_WIDGET_NOT_READY',
        message: `The box '${key}' is not built yet.`,
      });
    }

    /* every part denied or failed: nothing to show */
    if (Object.values(data).every((value) => value === null)) {
      throw forbidden();
    }

    return { key, generated_at: new Date().toISOString(), data };
  }

  /* ------------------------------ helpers ------------------------------ */

  /*
   * Runs one part when the caller holds one of its codes, inside the branches
   * of those codes. A failing source gives null for that part only.
   */
  async part<T>(
    p: Parts,
    codes: string[],
    run: (ctx: WidgetCtx) => Promise<T>,
  ): Promise<T | null> {
    const held = codes.filter((code) => holds(p.user, code));

    if (held.length === 0) return null;

    try {
      const scope = resolveScope(this.guard, p.user, held);

      if (p.branchId && !isBranchInScope(scope, p.branchId)) return null;

      const branches = await this.branchRows(p.branchId, scope);
      const zone = safeZone(branches[0]?.timezone_code ?? 'UTC');
      const now = await this.localNow(zone);

      return await run({
        user: p.user,
        query: p.query,
        branchId: p.branchId,
        branches,
        zone,
        today: now.date,
        hour: now.hour,
        allBranches:
          !p.branchId &&
          scope.all_branches &&
          scope.excluded_branch_ids.length === 0,
      });
    } catch {
      return null;
    }
  }

  async branchRows(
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

  async localNow(zone: string): Promise<{ date: string; hour: number }> {
    const result = await this.db().raw<{ rows: { d: string; h: number }[] }>(
      `SELECT to_char(now() AT TIME ZONE '${zone}', 'YYYY-MM-DD') AS d,
              extract(hour FROM now() AT TIME ZONE '${zone}')::int AS h`,
    );

    return { date: result.rows[0].d, hour: result.rows[0].h };
  }

  /* the branch name only when more than one branch is in the scope */
  branchName(ctx: WidgetCtx, id: string | null): string | null {
    if (ctx.branches.length < 2 || !id) return null;

    return ctx.branches.find((branch) => branch.id === id)?.name ?? null;
  }

  ids(ctx: WidgetCtx): string[] {
    return ctx.branches.map((branch) => branch.id);
  }

  private todayOrders(ctx: WidgetCtx, cancelled: boolean): Knex.QueryBuilder {
    const q = this.db()('pos_orders as o')
      .withSchema(APP)
      .join('branches as b', 'b.id', 'o.branch_id')
      .whereIn('o.branch_id', this.ids(ctx))
      .whereRaw('o.business_date = (now() AT TIME ZONE b.timezone_code)::date')
      .whereNot('o.status', 'merged')
      .whereNull('o.merged_into_order_id');

    if (!cancelled) void q.whereNotIn('o.status', ['cancelled', 'voided']);

    return q;
  }

  /* online store orders that did not become a POS order yet */
  private async onlineWaiting(
    ctx: WidgetCtx,
    todayOnly: boolean,
  ): Promise<number> {
    const q = this.db()('drc_orders as d')
      .withSchema(APP)
      .join('branches as b', 'b.id', 'd.branch_id')
      .whereIn('d.branch_id', this.ids(ctx))
      .where('d.status', 'placed')
      .whereNull('d.pos_order_id');

    if (todayOnly) {
      void q.whereRaw(
        '(d.created_at AT TIME ZONE b.timezone_code)::date = (now() AT TIME ZONE b.timezone_code)::date',
      );
    }

    const row = await q.first<{ n: number }>(
      this.db().raw('count(*)::int AS n'),
    );

    return n(row?.n);
  }

  /* ------------------------------ ops-now ------------------------------ */

  private async opsNow(p: Parts): Promise<Record<string, unknown>> {
    const db = this.db();
    const orderCodes = ['pos.order.view', OPS];
    const [
      openOrders,
      tables,
      cash,
      ordersToday,
      salesToday,
      todayOrders,
      salesByHour,
    ] = await Promise.all([
      this.part(p, orderCodes, async (ctx) => {
        const rows = await this.todayBase(ctx)
          .whereIn('o.status', OPEN)
          .groupByRaw('1')
          .select<{ key: string; n: string }[]>(
            db.raw(`${CHANNEL_SQL} AS key`),
            db.raw('count(*) AS n'),
          );
        const byChannel = Object.fromEntries(
          CHANNELS.map((channel) => [channel, 0]),
        ) as Record<string, number>;

        for (const row of rows) byChannel[row.key] = n(row.n);

        const onlineCounted = holds(p.user, 'drc.order.view');

        if (onlineCounted)
          byChannel.online += await this.onlineWaiting(ctx, false);

        return {
          total: Object.values(byChannel).reduce((s, v) => s + v, 0),
          by_channel: byChannel,
          pos_counted: true,
          online_counted: onlineCounted,
        };
      }),
      this.part(p, ['pos.table.view', OPS], async (ctx) => {
        const row = await db('tbl_tables as t')
          .withSchema(APP)
          .whereIn('t.branch_id', this.ids(ctx))
          .where('t.is_active', true)
          .first<{ total: string; open: string }>(
            db.raw('count(*) AS total'),
            db.raw(
              `count(*) FILTER (WHERE t.status = 'occupied' OR EXISTS (
                   SELECT 1 FROM app.pos_orders o
                   WHERE o.table_id = t.id AND o.status IN ('draft','confirmed','in_kitchen','ready','served','parked')
                 )) AS open`,
            ),
          );

        return { open: n(row?.open), total: n(row?.total) };
      }),
      this.part(p, ['ses.session.view', OPS], async (ctx) => {
        const row = await db('ses_cash_sessions as cs')
          .withSchema(APP)
          .whereIn('cs.branch_id', this.ids(ctx))
          .where('cs.status', 'open')
          .first<{ n: number }>(db.raw('count(*)::int AS n'));

        return { open: n(row?.n) };
      }),
      this.part(p, [VIEW, OPS, 'pos.order.view'], async (ctx) => {
        const row = await this.todayOrders(ctx, true).first<{ n: number }>(
          db.raw('count(*)::int AS n'),
        );

        return n(row?.n);
      }),
      this.part(p, [VIEW], async (ctx) => {
        const sales = await this.dashboard.sales(
          {
            branch_id: p.branchId,
            range: { from: null, to: null },
            period: 'today',
          },
          {
            all_branches: false,
            branch_ids: this.ids(ctx),
            excluded_branch_ids: [],
          },
        );

        return sales.totals.map((row) => ({
          currency_code: row.currency_code,
          net_sales: row.net_sales,
          gross_sales: row.gross_sales,
          invoices: row.invoices,
        }));
      }),
      this.part(p, orderCodes, async (ctx) => {
        const hours = await this.todayBase(ctx)
          .whereNotIn('o.status', ['cancelled', 'voided'])
          .groupByRaw('1, 2')
          .select<{ h: number; key: string; n: string }[]>(
            db.raw(
              'extract(hour FROM (o.created_at AT TIME ZONE b.timezone_code))::int AS h',
            ),
            db.raw(`${CHANNEL_SQL} AS key`),
            db.raw('count(*) AS n'),
          );
        const byHour = Array.from({ length: ctx.hour + 1 }, (_, hour) => ({
          hour,
          orders: 0,
        }));
        const byChannel = Object.fromEntries(
          CHANNELS.map((channel) => [channel, 0]),
        ) as Record<string, number>;

        for (const row of hours) {
          if (row.h < byHour.length) byHour[row.h].orders += n(row.n);

          byChannel[row.key] += n(row.n);
        }

        const onlineCounted = holds(p.user, 'drc.order.view');

        if (onlineCounted) {
          const extra = await this.onlineWaiting(ctx, true);

          byChannel.online += extra;
        }

        return {
          by_hour: byHour,
          by_channel: byChannel,
          pos_counted: true,
          online_counted: onlineCounted,
          capped: false,
        };
      }),
      this.part(p, [VIEW], async (ctx) => this.salesByHour(ctx)),
    ]);

    return {
      open_orders: openOrders,
      tables,
      cash_sessions: cash,
      orders_today: ordersToday,
      orders_today_capped: false,
      sales_today: salesToday,
      today_orders: todayOrders,
      sales_by_hour: salesByHour,
      partial: false,
    };
  }

  private todayBase(ctx: WidgetCtx): Knex.QueryBuilder {
    return this.todayOrders(ctx, true);
  }

  /* net sales per hour (invoices minus refunds), one currency or null */
  private async salesByHour(ctx: WidgetCtx): Promise<unknown> {
    const db = this.db();
    const ids = this.ids(ctx);
    const hour = (col: string): string =>
      `extract(hour FROM (${col} AT TIME ZONE b.timezone_code))::int`;
    const [invoices, refunds] = await Promise.all([
      db('pos_invoices as i')
        .withSchema(APP)
        .join('branches as b', 'b.id', 'i.branch_id')
        .whereIn('i.branch_id', ids)
        .whereRaw(
          'i.business_date = (now() AT TIME ZONE b.timezone_code)::date',
        )
        .groupByRaw('1, 2')
        .select<{ h: number; currency_code: string; amount: string }[]>(
          db.raw(`${hour('i.issued_at')} AS h`),
          'b.currency_code',
          db.raw('coalesce(sum(i.grand_total), 0) AS amount'),
        ),
      db('pos_refunds as r')
        .withSchema(APP)
        .join('branches as b', 'b.id', 'r.branch_id')
        .where('r.status', 'completed')
        .whereIn('r.branch_id', ids)
        .whereRaw(
          'r.business_date = (now() AT TIME ZONE b.timezone_code)::date',
        )
        .groupByRaw('1, 2')
        .select<{ h: number; currency_code: string; amount: string }[]>(
          db.raw(`${hour('r.created_at')} AS h`),
          'b.currency_code',
          db.raw('coalesce(sum(r.amount), 0) AS amount'),
        ),
    ]);
    const currencies = new Set([
      ...invoices.map((row) => row.currency_code),
      ...refunds.map((row) => row.currency_code),
    ]);

    /* more than one currency cannot be one line */
    if (currencies.size > 1) return null;

    const currency = [...currencies][0] ?? ctx.branches[0]?.currency_code ?? '';
    const values = Array.from({ length: ctx.hour + 1 }, () => new Decimal(0));

    for (const row of invoices) {
      if (row.h < values.length) values[row.h] = values[row.h].plus(row.amount);
    }

    for (const row of refunds) {
      if (row.h < values.length)
        values[row.h] = values[row.h].minus(row.amount);
    }

    return {
      currency_code: currency,
      hours: values.map((value, h) => ({ hour: h, amount: value.toFixed(4) })),
    };
  }

  /* --------------------------- bookings-today -------------------------- */

  private async bookingsToday(p: Parts): Promise<Record<string, unknown>> {
    const db = this.db();
    const data = await this.part(
      p,
      ['drc.reservation.manage', 'drc.reservation.view'],
      async (ctx) => {
        const rows = await db('drc_reservations as r')
          .withSchema(APP)
          .join('branches as b', 'b.id', 'r.branch_id')
          .leftJoin('tbl_tables as t', 't.id', 'r.table_id')
          .whereIn('r.branch_id', this.ids(ctx))
          .whereRaw(
            '(r.starts_at AT TIME ZONE b.timezone_code)::date = (now() AT TIME ZONE b.timezone_code)::date',
          )
          .orderBy('r.starts_at')
          .select<
            {
              branch_id: string;
              guest_name: string;
              party_size: number;
              starts_at: Date;
              status: string;
              late_minutes: number | null;
              table_label: string | null;
              hour: number;
            }[]
          >(
            'r.branch_id',
            'r.guest_name',
            'r.party_size',
            'r.starts_at',
            'r.status',
            'r.late_minutes',
            't.code as table_label',
            db.raw(
              'extract(hour FROM (r.starts_at AT TIME ZONE b.timezone_code))::int AS hour',
            ),
          );
        const nowMs = Date.now();
        const counts: Record<string, number> = {
          upcoming: 0,
          running_late: 0,
          late: 0,
          seated: 0,
          completed: 0,
          no_show: 0,
          cancelled: 0,
        };
        const states = rows.map((row) => {
          let state = row.status;

          if (row.status === 'booked') {
            const grace = Math.max(10, row.late_minutes ?? 0) * 60000;

            if (nowMs > row.starts_at.getTime() + grace) state = 'late';
            else if (row.late_minutes !== null) state = 'running_late';
            else state = 'upcoming';
          }

          counts[state] = (counts[state] ?? 0) + 1;

          return state;
        });
        const waiting = ['upcoming', 'running_late', 'late'];
        const hours = new Map<number, { bookings: number; guests: number }>();
        let guests = 0;

        rows.forEach((row, i) => {
          if (waiting.includes(states[i])) guests += row.party_size;

          if (row.status === 'cancelled' || row.status === 'no_show') return;

          const entry = hours.get(row.hour) ?? { bookings: 0, guests: 0 };

          entry.bookings += 1;
          entry.guests += row.party_size;
          hours.set(row.hour, entry);
        });

        const next = rows
          .map((row, i) => ({ row, state: states[i] }))
          .filter((entry) => ['upcoming', 'running_late'].includes(entry.state))
          .slice(0, 5)
          .map(({ row, state }) => ({
            starts_at: row.starts_at.toISOString(),
            guest_name: row.guest_name,
            party_size: row.party_size,
            state,
            late_minutes: row.late_minutes,
            table_label: row.table_label,
            branch_name: this.branchName(ctx, row.branch_id),
          }));

        return {
          date: ctx.today,
          total: rows.length,
          counts,
          guests_expected: guests,
          arrivals_by_hour: [...hours.entries()]
            .sort((a, b) => a[0] - b[0])
            .map(([hour, entry]) => ({ hour, ...entry })),
          next,
          partial: false,
        };
      },
    );

    return data ?? { date: null };
  }

  /* ------------------------------- kitchen ----------------------------- */

  private async kitchen(p: Parts): Promise<Record<string, unknown>> {
    const db = this.db();
    const kdsCodes = ['kds.ticket.view', OPS];
    const [main, paused] = await Promise.all([
      this.part(p, kdsCodes, async (ctx) => {
        const ids = this.ids(ctx);
        const tickets = await db('kds_tickets as t')
          .withSchema(APP)
          .join('kds_ticket_items as i', 'i.ticket_id', 't.id')
          .leftJoin('kds_stations as s', 's.id', 't.station_id')
          .where('t.closed_at', null)
          .whereIn('t.branch_id', ids)
          .groupBy(
            't.id',
            't.branch_id',
            's.name',
            't.fired_at',
            't.created_at',
            't.target_prep_seconds',
          )
          .havingRaw(
            "count(*) FILTER (WHERE i.status IN ('queued','cooking','void_requested')) > 0",
          )
          .select<
            {
              branch_id: string;
              station: string | null;
              fired_at: Date | null;
              created_at: Date;
              late: boolean;
              started: boolean;
            }[]
          >(
            't.branch_id',
            's.name as station',
            't.fired_at',
            't.created_at',
            db.raw(
              "t.fired_at IS NOT NULL AND now() - t.fired_at >= (t.target_prep_seconds * interval '1 second') AS late",
            ),
            db.raw(
              "bool_or(i.status IN ('cooking','ready','bumped') OR i.started_at IS NOT NULL) AS started",
            ),
          );
        const stations = await db('kds_stations as s')
          .withSchema(APP)
          .whereIn('s.branch_id', ids)
          .where('s.is_active', true)
          .select<{ id: string; name: string; branch_id: string }[]>(
            's.id',
            's.name',
            's.branch_id',
          );
        const byStation = new Map<
          string,
          {
            name: string;
            branch_id: string;
            waiting: number;
            in_progress: number;
            late: number;
          }
        >();
        const key = (branch: string, name: string | null): string =>
          `${branch}|${name ?? ''}`;

        for (const station of stations) {
          byStation.set(key(station.branch_id, station.name), {
            name: station.name,
            branch_id: station.branch_id,
            waiting: 0,
            in_progress: 0,
            late: 0,
          });
        }

        let waiting = 0;
        let inProgress = 0;
        let late = 0;
        let oldest: { at: Date; station: string | null } | null = null;

        for (const ticket of tickets) {
          const entry = byStation.get(key(ticket.branch_id, ticket.station));

          if (ticket.started) {
            inProgress += 1;

            if (entry) entry.in_progress += 1;
          } else {
            waiting += 1;

            if (entry) entry.waiting += 1;

            const at = ticket.fired_at ?? ticket.created_at;

            if (!oldest || at < oldest.at)
              oldest = { at, station: ticket.station };
          }

          if (ticket.late) {
            late += 1;

            if (entry) entry.late += 1;
          }
        }

        const done = 'coalesce(i.ready_at, i.bumped_at)';
        const prep = await db('kds_ticket_items as i')
          .withSchema(APP)
          .join('kds_tickets as t', 't.id', 'i.ticket_id')
          .join('branches as b', 'b.id', 't.branch_id')
          .whereIn('t.branch_id', ids)
          .whereIn('i.status', ['ready', 'bumped'])
          .whereNotNull('t.fired_at')
          .whereRaw(`${done} IS NOT NULL`)
          .whereRaw(
            `(${done} AT TIME ZONE b.timezone_code)::date = (now() AT TIME ZONE b.timezone_code)::date`,
          )
          .groupByRaw('1')
          .select<{ h: number; avg_min: string; n: string }[]>(
            db.raw(
              `extract(hour FROM (${done} AT TIME ZONE b.timezone_code))::int AS h`,
            ),
            db.raw(
              `avg(extract(epoch FROM (${done} - t.fired_at)) / 60) AS avg_min`,
            ),
            db.raw('count(*) AS n'),
          );
        const samples = prep.reduce((s, row) => s + n(row.n), 0);
        const weighted = prep.reduce(
          (s, row) => s + n(row.avg_min) * n(row.n),
          0,
        );
        const round1 = (value: number): number => Math.round(value * 10) / 10;

        return {
          tickets: {
            waiting,
            in_progress: inProgress,
            late,
            oldest_waiting_minutes: oldest
              ? Math.max(
                  0,
                  Math.round((Date.now() - oldest.at.getTime()) / 60000),
                )
              : null,
            oldest_waiting_station: oldest?.station ?? null,
          },
          stations: [...byStation.values()]
            .sort(
              (a, b) =>
                b.waiting + b.in_progress - (a.waiting + a.in_progress) ||
                a.name.localeCompare(b.name),
            )
            .map((station) => ({
              name: station.name,
              branch_name: this.branchName(ctx, station.branch_id),
              waiting: station.waiting,
              in_progress: station.in_progress,
              late: station.late,
            })),
          avg_prep_minutes: samples > 0 ? round1(weighted / samples) : null,
          prep_samples: samples,
          prep_by_hour: prep
            .sort((a, b) => a.h - b.h)
            .map((row) => ({
              hour: row.h,
              avg_minutes: round1(n(row.avg_min)),
              samples: n(row.n),
            })),
        };
      }),
      this.part(p, ['mnu.item.view', OPS], async (ctx) => {
        const base = db('mnu_item_suspensions as s')
          .withSchema(APP)
          .join('mnu_items as i', 'i.id', 's.item_id')
          .whereIn('s.branch_id', this.ids(ctx))
          .whereNull('s.ended_at')
          .where((builder) => {
            void builder
              .whereNull('s.auto_reset_at')
              .orWhere('s.auto_reset_at', '>', db.fn.now());
          });
        const [count, rows] = await Promise.all([
          base.clone().first<{ n: number }>(db.raw('count(*)::int AS n')),
          base
            .clone()
            .orderBy('s.started_at', 'desc')
            .limit(5)
            .select<{ name: string; started_at: Date; branch_id: string }[]>(
              'i.name',
              's.started_at',
              's.branch_id',
            ),
        ]);

        return {
          count: n(count?.n),
          items: rows.map((row) => ({
            name: row.name,
            names: {},
            since: row.started_at.toISOString(),
            branch_name: this.branchName(ctx, row.branch_id),
          })),
        };
      }),
    ]);

    return {
      tickets: main ? main.tickets : null,
      stations: main ? main.stations : null,
      avg_prep_minutes: main ? main.avg_prep_minutes : null,
      prep_samples: main ? main.prep_samples : null,
      prep_by_hour: main ? main.prep_by_hour : null,
      paused_items: paused,
    };
  }

  /* ----------------------------- inventory ----------------------------- */

  /* rows of a table with a nullable branch (null = management warehouses) */
  private inScope(q: Knex.QueryBuilder, column: string, ctx: WidgetCtx): void {
    const ids = this.ids(ctx);

    void q.where((builder) => {
      void builder.whereIn(column, ids);

      if (ctx.allBranches) void builder.orWhereNull(column);
    });
  }

  private async inventory(p: Parts): Promise<Record<string, unknown>> {
    const db = this.db();
    const [reorder, expiring, transfers] = await Promise.all([
      this.part(p, ['inv.reorder_alert.view'], async (ctx) => {
        const ratio =
          'CASE WHEN a.reorder_level > 0 THEN a.current_qty / a.reorder_level ELSE 0 END';
        const sev = `CASE WHEN ${ratio} <= 0.25 THEN 0 WHEN ${ratio} <= 0.5 THEN 1 ELSE 2 END`;
        const base = db('inv_reorder_alerts as a')
          .withSchema(APP)
          .where('a.status', 'open');

        this.inScope(base, 'a.branch_id', ctx);

        const [count, rows] = await Promise.all([
          base.clone().first<{ n: number }>(db.raw('count(*)::int AS n')),
          base
            .clone()
            .join('inv_items as i', 'i.id', 'a.item_id')
            .leftJoin('uom_units as u', 'u.id', 'i.base_uom_id')
            .leftJoin('branches as b', 'b.id', 'a.branch_id')
            .orderByRaw(`${sev}, ${ratio}`)
            .limit(5)
            .select<
              {
                item_name: string;
                branch_id: string | null;
                on_hand: string;
                reorder_level: string;
                unit: string | null;
                sev: number;
              }[]
            >(
              'i.name as item_name',
              'a.branch_id',
              'a.current_qty as on_hand',
              'a.reorder_level',
              'u.code as unit',
              db.raw(`${sev} AS sev`),
            ),
        ]);
        const names = ['critical', 'high', 'normal'];

        return {
          count: n(count?.n),
          top: rows.map((row) => ({
            item_name: row.item_name,
            branch_name: this.branchName(ctx, row.branch_id),
            on_hand: new Decimal(row.on_hand).toFixed(4),
            reorder_level: new Decimal(row.reorder_level).toFixed(4),
            unit: row.unit,
            severity: names[n(row.sev)],
          })),
        };
      }),
      this.part(p, ['inv.batch.view'], async (ctx) => {
        const days = 7;
        const grouped = db('inv_stock_movements as m')
          .withSchema(APP)
          .join('inv_batches as b', 'b.id', 'm.batch_id')
          .join('inv_items as i', 'i.id', 'b.item_id')
          .where('b.is_blocked', false);

        this.inScope(grouped, 'm.branch_id', ctx);

        void grouped
          .groupBy('b.id', 'm.warehouse_id', 'b.expiry_date', 'i.name')
          .havingRaw(
            'sum(m.qty_signed) > 0 AND b.expiry_date <= (?::date + ?::int)',
            [ctx.today, days],
          )
          .select<
            { batch_id: string; item_name: string; expiry_date: string }[]
          >(
            'b.id as batch_id',
            'i.name as item_name',
            db.raw("to_char(b.expiry_date, 'YYYY-MM-DD') AS expiry_date"),
          );

        const rows = (await grouped) as {
          batch_id: string;
          item_name: string;
          expiry_date: string;
        }[];
        const live = rows
          .filter((row) => row.expiry_date >= ctx.today)
          .sort((a, b) => a.expiry_date.localeCompare(b.expiry_date));
        const dayMs = 86400000;

        return {
          days,
          count: live.length,
          expired: rows.length - live.length,
          nearest: live.slice(0, 3).map((row) => ({
            batch_id: row.batch_id,
            item_name: row.item_name,
            expiry_date: row.expiry_date,
            days_to_expiry: Math.round(
              (Date.parse(row.expiry_date) - Date.parse(ctx.today)) / dayMs,
            ),
          })),
        };
      }),
      this.part(p, ['trf.transfer_request.view'], async (ctx) => {
        const ids = this.ids(ctx);
        const row = await db('trf_transfers as t')
          .withSchema(APP)
          .where('t.status', 'in_transit')
          .where((builder) => {
            void builder
              .whereIn('t.source_branch_id', ids)
              .orWhereIn('t.destination_branch_id', ids);
          })
          .first<{ n: number; arriving: number; late: number }>(
            db.raw('count(*)::int AS n'),
            db.raw(
              'count(*) FILTER (WHERE ?::uuid IS NOT NULL AND t.destination_branch_id = ?::uuid)::int AS arriving',
              [ctx.branchId, ctx.branchId],
            ),
            db.raw(
              'count(*) FILTER (WHERE t.expected_arrival_at < now())::int AS late',
            ),
          );

        return {
          in_transit: n(row?.n),
          arriving: ctx.branchId ? n(row?.arriving) : null,
          late: n(row?.late),
        };
      }),
    ]);

    return {
      reorder,
      expiring,
      /* no stock-count / waste-log tables exist in this backend yet */
      counts: null,
      transfers,
      waste: null,
    };
  }

  /* ---------------------------- purchasing ----------------------------- */

  private async purchasing(p: Parts): Promise<Record<string, unknown>> {
    const db = this.db();
    const pending = (table: string, codes: string[]): Promise<number | null> =>
      this.part(p, codes, async (ctx) => {
        const row = await db(`${table} as t`)
          .withSchema(APP)
          .where('t.status', 'pending_approval')
          .whereIn('t.branch_id', this.ids(ctx))
          .first<{ n: number }>(db.raw('count(*)::int AS n'));

        return n(row?.n);
      });
    const [requests, orders, deliveries, invoices, receipts, spend] =
      await Promise.all([
        pending('pur_purchase_requests', ['pur.request.view']),
        pending('pur_purchase_orders', ['pur.order.view']),
        this.part(p, ['pur.order.view'], async (ctx) => {
          const rows = await db('pur_purchase_orders as o')
            .withSchema(APP)
            .join('pur_suppliers as s', 's.id', 'o.supplier_id')
            .whereIn('o.branch_id', this.ids(ctx))
            .whereIn('o.status', ['approved', 'sent', 'partially_received'])
            .whereNotNull('o.expected_date')
            .orderBy('o.expected_date')
            .select<
              { id: string; supplier_name: string; expected_date: string }[]
            >(
              'o.id',
              's.name as supplier_name',
              db.raw("to_char(o.expected_date, 'YYYY-MM-DD') AS expected_date"),
            );
          const state = (date: string): string =>
            date < ctx.today
              ? 'overdue'
              : date === ctx.today
                ? 'today'
                : 'upcoming';

          return {
            due_today: rows.filter(
              (row) => state(row.expected_date) === 'today',
            ).length,
            overdue: rows.filter(
              (row) => state(row.expected_date) === 'overdue',
            ).length,
            next: rows.slice(0, 3).map((row) => ({
              id: row.id,
              supplier_name: row.supplier_name,
              expected_date: row.expected_date,
              state: state(row.expected_date),
            })),
          };
        }),
        this.part(p, ['pur.invoice.view'], async (ctx) => {
          const open =
            '(i.total - i.paid_amount - coalesce(i.credited_amount, 0))';
          const rows = await db('pur_invoices as i')
            .withSchema(APP)
            .join('branches as b', 'b.id', 'i.branch_id')
            .where('i.status', 'posted')
            .whereIn('i.branch_id', this.ids(ctx))
            .whereRaw(`${open} > 0`)
            .groupByRaw('1, 2')
            .select<
              {
                bucket: string;
                currency_code: string;
                n: number;
                amount: string;
              }[]
            >(
              db.raw(
                `CASE WHEN i.due_date < ?::date THEN 'overdue'
                      WHEN i.due_date <= (?::date + 7) THEN 'soon'
                      ELSE 'later' END AS bucket`,
                [ctx.today, ctx.today],
              ),
              'b.currency_code',
              db.raw('count(*)::int AS n'),
              db.raw(`coalesce(sum(${open}), 0) AS amount`),
            );
          const of = (bucket: string): { count: number; totals: unknown[] } => {
            const mine = rows.filter((row) => row.bucket === bucket);

            return {
              count: mine.reduce((sum, row) => sum + n(row.n), 0),
              totals: mine.map((row) => ({
                currency_code: row.currency_code,
                amount: new Decimal(row.amount).toFixed(4),
              })),
            };
          };
          const soon = of('soon');
          const overdue = of('overdue');
          const later = of('later');

          return {
            due_soon_count: soon.count,
            overdue_count: overdue.count,
            due_soon_totals: soon.totals,
            overdue_totals: overdue.totals,
            later_count: later.count,
            later_totals: later.totals,
          };
        }),
        this.part(p, ['pur.receipt.view'], async (ctx) => {
          const rows = await db('pur_goods_receipts as r')
            .withSchema(APP)
            .join('pur_suppliers as s', 's.id', 'r.supplier_id')
            .join('warehouses as w', 'w.id', 'r.warehouse_id')
            .join('branches as b', 'b.id', 'r.branch_id')
            .where('r.status', 'posted')
            .whereIn('r.branch_id', this.ids(ctx))
            .orderBy([
              { column: 'r.receipt_date', order: 'desc' },
              { column: 'r.created_at', order: 'desc' },
            ])
            .limit(3)
            .select<
              {
                id: string;
                supplier_name: string;
                warehouse_name: string;
                receipt_date: string;
                currency_code: string;
                total: string;
              }[]
            >(
              'r.id',
              's.name as supplier_name',
              'w.name as warehouse_name',
              db.raw("to_char(r.receipt_date, 'YYYY-MM-DD') AS receipt_date"),
              'b.currency_code',
              db.raw(
                '(SELECT coalesce(sum(l.total_cost), 0) FROM app.pur_goods_receipt_lines l WHERE l.receipt_id = r.id) AS total',
              ),
            );

          return rows.map((row) => ({
            id: row.id,
            supplier_name: row.supplier_name,
            warehouse_name: row.warehouse_name,
            receipt_date: row.receipt_date,
            total: new Decimal(row.total).toFixed(4),
            currency_code: row.currency_code,
          }));
        }),
        this.part(p, ['pur.invoice.view'], async (ctx) => {
          const [year, month] = ctx.today.split('-').map(Number);
          const months = Array.from({ length: 6 }, (_, i) => {
            const idx = year * 12 + (month - 1) - (5 - i);

            return `${Math.floor(idx / 12)}-${String((idx % 12) + 1).padStart(2, '0')}`;
          });
          const rows = await db('pur_invoices as i')
            .withSchema(APP)
            .join('branches as b', 'b.id', 'i.branch_id')
            .join('pur_suppliers as s', 's.id', 'i.supplier_id')
            .where('i.status', 'posted')
            .whereIn('i.branch_id', this.ids(ctx))
            .whereRaw("to_char(i.invoice_date, 'YYYY-MM') >= ?", [months[0]])
            .whereRaw("to_char(i.invoice_date, 'YYYY-MM') <= ?", [months[5]])
            .groupByRaw('1, 2, 3, 4')
            .select<
              {
                m: string;
                currency_code: string;
                supplier_name: string;
                n: number;
                amount: string;
              }[]
            >(
              db.raw("to_char(i.invoice_date, 'YYYY-MM') AS m"),
              'b.currency_code',
              's.name as supplier_name',
              db.raw('s.id AS supplier_id'),
              db.raw('count(*)::int AS n'),
              db.raw('coalesce(sum(i.total), 0) AS amount'),
            );
          const counts = months.map((m) =>
            rows
              .filter((row) => row.m === m)
              .reduce((sum, row) => sum + n(row.n), 0),
          );
          const currencies = [
            ...new Set(rows.map((row) => row.currency_code)),
          ].sort();

          return {
            months,
            counts,
            by_currency: currencies.map((code) => {
              const mine = rows.filter((row) => row.currency_code === code);
              const amounts = months.map((m) =>
                mine
                  .filter((row) => row.m === m)
                  .reduce((sum, row) => sum.plus(row.amount), new Decimal(0)),
              );
              const suppliers = new Map<
                string,
                { amount: Decimal; invoices: number }
              >();

              for (const row of mine) {
                const entry = suppliers.get(row.supplier_name) ?? {
                  amount: new Decimal(0),
                  invoices: 0,
                };

                entry.amount = entry.amount.plus(row.amount);
                entry.invoices += n(row.n);
                suppliers.set(row.supplier_name, entry);
              }

              return {
                currency_code: code,
                amounts: amounts.map((value) => value.toFixed(4)),
                total: amounts
                  .reduce((sum, value) => sum.plus(value), new Decimal(0))
                  .toFixed(4),
                top_suppliers: [...suppliers.entries()]
                  .sort((a, b) => b[1].amount.comparedTo(a[1].amount))
                  .slice(0, 5)
                  .map(([supplier_name, entry]) => ({
                    supplier_name,
                    amount: entry.amount.toFixed(4),
                    invoices: entry.invoices,
                  })),
              };
            }),
          };
        }),
      ]);

    return {
      approvals:
        requests === null && orders === null ? null : { requests, orders },
      deliveries,
      invoices,
      receipts,
      spend,
    };
  }

  /* ------------------------------ finance ------------------------------ */

  /*
   * The books a finance part reads. No branch: every book the caller may
   * read. A branch with its own book: that book. A branch that posts to the
   * mother's book: the mother's book, tagged with the branch.
   */
  private async financeBooks(
    p: Parts,
    ctx: WidgetCtx,
    code: string,
  ): Promise<{ id: string; tag: string | null; currency: string }[]> {
    const all = (await this.books.listAll()).filter((book) => book.initialized);
    const readable = all.filter((book) =>
      this.bookAccess.canRead(p.user, code, book.branch_id, book.is_mother),
    );
    let picked: { id: string; tag: string | null }[];

    if (!ctx.branchId) {
      picked = readable.map((book) => ({ id: book.branch_id, tag: null }));
    } else {
      const own = readable.find((book) => book.branch_id === ctx.branchId);
      const mother = readable.find((book) => book.is_mother);

      picked = own
        ? [{ id: own.branch_id, tag: null }]
        : mother
          ? [{ id: mother.branch_id, tag: ctx.branchId }]
          : [];
    }

    if (picked.length === 0) return [];

    const currencies = await this.db()('branches as b')
      .withSchema(APP)
      .whereIn(
        'b.id',
        picked.map((book) => book.id),
      )
      .select<{ id: string; currency_code: string }[]>(
        'b.id',
        'b.currency_code',
      );

    return picked.map((book) => ({
      ...book,
      currency:
        currencies.find((row) => row.id === book.id)?.currency_code ?? '',
    }));
  }

  private async ledgerBalances(
    bookId: string,
    accountIds: string[],
    today: string,
  ): Promise<Map<string, Decimal>> {
    const result = new Map<string, Decimal>();

    if (accountIds.length === 0) return result;

    const rows = await this.db()('acc_journal_lines as l')
      .withSchema(APP)
      .join('acc_journal_entries as e', 'e.id', 'l.entry_id')
      .where('e.book_branch_id', bookId)
      .whereIn('e.status', ['posted', 'reversed'])
      .where('e.entry_date', '<=', today)
      .whereIn('l.account_id', accountIds)
      .groupBy('l.account_id')
      .select<{ account_id: string; net: string }[]>(
        'l.account_id',
        this.db().raw('coalesce(sum(l.debit - l.credit), 0) AS net'),
      );

    for (const row of rows) result.set(row.account_id, new Decimal(row.net));

    return result;
  }

  private async financeBalances(
    p: Parts,
    ctx: WidgetCtx,
  ): Promise<Record<string, unknown> | null> {
    /* a branch that posts to the mother's book has no balance of its own */
    const books = (
      await this.financeBooks(p, ctx, 'acc.chart-of-accounts.view')
    ).filter((book) => book.tag === null);

    if (books.length === 0) return null;

    const db = this.db();
    const seeBank = holds(p.user, 'bnk.bank_account.view');
    const totals = new Map<string, { cash: Decimal; bank: Decimal }>();
    const banks: {
      name: string;
      currency_code: string;
      account_currency: string | null;
      balance: Decimal;
    }[] = [];

    for (const book of books) {
      const bankAccounts = await db('bnk_bank_accounts as ba')
        .withSchema(APP)
        .where('ba.branch_id', book.id)
        .where('ba.is_active', true)
        .select<
          {
            gl_account_id: string;
            bank_name: string;
            account_name: string | null;
            currency_code: string;
          }[]
        >(
          'ba.gl_account_id',
          'ba.bank_name',
          'ba.account_name',
          'ba.currency_code',
        );
      const bankIds = bankAccounts.map((row) => row.gl_account_id);
      const cashAccounts = await db('acc_accounts as a')
        .withSchema(APP)
        .where('a.book_branch_id', book.id)
        .where('a.is_postable', true)
        .where('a.is_active', true)
        .where('a.account_type', 'asset')
        .whereNotIn('a.id', bankIds)
        .where((builder) => {
          void builder.where('a.cash_flow_class', 'cash').orWhere((inner) => {
            void inner
              .whereNull('a.cash_flow_class')
              .whereIn('a.system_key', ['cash_drawer', 'cash_main']);
          });
        })
        .select<{ id: string }[]>('a.id');
      const net = await this.ledgerBalances(
        book.id,
        [...bankIds, ...cashAccounts.map((row) => row.id)],
        ctx.today,
      );
      const entry = totals.get(book.currency) ?? {
        cash: new Decimal(0),
        bank: new Decimal(0),
      };

      for (const account of cashAccounts) {
        entry.cash = entry.cash.plus(net.get(account.id) ?? 0);
      }

      for (const account of bankAccounts) {
        const balance = net.get(account.gl_account_id) ?? new Decimal(0);

        entry.bank = entry.bank.plus(balance);
        banks.push({
          name: account.account_name
            ? `${account.bank_name} — ${account.account_name}`
            : account.bank_name,
          currency_code: book.currency,
          account_currency:
            account.currency_code !== book.currency
              ? account.currency_code
              : null,
          balance,
        });
      }

      totals.set(book.currency, entry);
    }

    return {
      totals: [...totals.entries()].map(([currency_code, entry]) => ({
        currency_code,
        cash: seeBank ? entry.cash.toFixed(4) : null,
        bank: seeBank ? entry.bank.toFixed(4) : null,
        total: entry.cash.plus(entry.bank).toFixed(4),
      })),
      banks: seeBank
        ? banks
            .sort((a, b) => b.balance.comparedTo(a.balance))
            .map((bank) => ({ ...bank, balance: bank.balance.toFixed(4) }))
        : null,
    };
  }

  private async financeParties(
    p: Parts,
    ctx: WidgetCtx,
  ): Promise<Record<string, unknown> | null> {
    const books = (
      await this.financeBooks(p, ctx, 'acc.general-ledger.view')
    ).filter((book) => book.tag === null);

    if (books.length === 0) return null;

    const totals = new Map<
      string,
      { receivables: Decimal | null; payables: Decimal | null }
    >();
    const sum = async (
      type: 'delivery_provider' | 'supplier',
      bookId: string,
    ): Promise<Decimal | null> => {
      try {
        const view = await this.parties.getBalances(
          type,
          {
            book_branch_id: bookId,
            as_of: ctx.today,
            only_open: true,
          },
          p.user,
        );

        return new Decimal(view.totals.balance);
      } catch {
        return null;
      }
    };

    for (const book of books) {
      const [receivables, payables] = await Promise.all([
        sum('delivery_provider', book.id),
        sum('supplier', book.id),
      ]);
      const entry = totals.get(book.currency) ?? {
        receivables: null,
        payables: null,
      };
      const add = (a: Decimal | null, b: Decimal | null): Decimal | null =>
        b === null ? a : (a ?? new Decimal(0)).plus(b);

      entry.receivables = add(entry.receivables, receivables);
      entry.payables = add(entry.payables, payables);
      totals.set(book.currency, entry);
    }

    return {
      totals: [...totals.entries()].map(([currency_code, entry]) => ({
        currency_code,
        receivables: entry.receivables?.toFixed(4) ?? null,
        payables: entry.payables?.toFixed(4) ?? null,
      })),
    };
  }

  /* revenue / expenses / net of [from, to] per book currency */
  private async financeResult(
    p: Parts,
    ctx: WidgetCtx,
    from: string,
    to: string,
  ): Promise<
    Map<string, { revenue: Decimal; expenses: Decimal; net: Decimal }>
  > {
    const books = await this.financeBooks(p, ctx, 'acc.trial-balance.view');
    const out = new Map<
      string,
      { revenue: Decimal; expenses: Decimal; net: Decimal }
    >();

    for (const book of books) {
      const statement = await this.statements.getIncomeStatement(
        {
          book_branch_id: book.id,
          branch_id: book.tag ?? undefined,
          from,
          to,
          hide_zero: true,
        },
        p.user,
      );
      const s = statement.summary;
      const entry = out.get(book.currency) ?? {
        revenue: new Decimal(0),
        expenses: new Decimal(0),
        net: new Decimal(0),
      };

      entry.revenue = entry.revenue.plus(s.net_sales).plus(s.other_income);
      entry.expenses = entry.expenses
        .plus(s.cost_of_sales)
        .plus(s.operating_expenses)
        .plus(s.financial_expenses)
        .plus(s.other_expenses);
      entry.net = entry.net.plus(s.net_income);
      out.set(book.currency, entry);
    }

    return out;
  }

  private async finance(p: Parts): Promise<Record<string, unknown>> {
    const db = this.db();
    const query = p.query;
    const supplied = [query.from, query.to].filter(Boolean) as string[];

    if (
      (query.from && !query.to) ||
      (!query.from && query.to) ||
      supplied.some((day) => !isRealDate(day)) ||
      (query.from && query.to && query.from > query.to)
    ) {
      throw new UnprocessableEntityException({
        code: 'DASHBOARD_RANGE_INVALID',
        message: 'from and to must be real dates (YYYY-MM-DD) with from <= to.',
      });
    }

    if (query.from && query.to && daysBetween(query.from, query.to) > 366) {
      throw new UnprocessableEntityException({
        code: 'DASHBOARD_RANGE_TOO_LONG',
        message: 'The period is longer than 366 days.',
      });
    }

    const totalsOf = (
      map: Map<string, { revenue: Decimal; expenses: Decimal; net: Decimal }>,
    ): unknown[] =>
      [...map.entries()].map(([currency_code, v]) => ({
        currency_code,
        revenue: v.revenue.toFixed(4),
        expenses: v.expenses.toFixed(4),
        net: v.net.toFixed(4),
      }));
    const rangeOf = (ctx: WidgetCtx): { from: string; to: string } => ({
      from: query.from ?? ctx.today,
      to: query.to ?? ctx.today,
    });
    const [balances, parties, results, trend, approvals, cheques] =
      await Promise.all([
        this.part(p, ['acc.chart-of-accounts.view'], (ctx) =>
          this.financeBalances(p, ctx),
        ),
        this.part(p, ['acc.general-ledger.view'], (ctx) =>
          this.financeParties(p, ctx),
        ),
        this.part(p, ['acc.trial-balance.view'], async (ctx) => {
          const range = rangeOf(ctx);
          const length = daysBetween(range.from, range.to);
          const prev = {
            from: addDays(range.from, -length),
            to: addDays(range.from, -1),
          };
          const [current, previous] = await Promise.all([
            this.financeResult(p, ctx, range.from, range.to),
            this.financeResult(p, ctx, prev.from, prev.to),
          ]);

          return {
            period: range,
            results: { totals: totalsOf(current) },
            previous: { ...prev, totals: totalsOf(previous) },
          };
        }),
        this.part(p, ['acc.trial-balance.view'], async (ctx) => {
          const month = monthOf(ctx.today);
          const months = Array.from({ length: 6 }, (_, i) =>
            addMonths(month, i - 5),
          );
          const settled = await Promise.all(
            months.map(async (m) => {
              try {
                const last = `${m}-${String(daysInMonth(m)).padStart(2, '0')}`;

                return await this.financeResult(
                  p,
                  ctx,
                  `${m}-01`,
                  last > ctx.today ? ctx.today : last,
                );
              } catch {
                return null;
              }
            }),
          );
          const currencies = [
            ...new Set(settled.flatMap((map) => (map ? [...map.keys()] : []))),
          ].sort();
          const pick = (
            code: string,
            field: 'revenue' | 'expenses' | 'net',
          ): (string | null)[] =>
            settled.map((map) =>
              map
                ? (map.get(code)?.[field] ?? new Decimal(0)).toFixed(4)
                : null,
            );

          return {
            months,
            totals: currencies.map((currency_code) => ({
              currency_code,
              revenue: pick(currency_code, 'revenue'),
              expenses: pick(currency_code, 'expenses'),
              net: pick(currency_code, 'net'),
            })),
          };
        }),
        this.part(
          p,
          ['acc.journal-entry.view', 'acc.journal-entry.approve'],
          async (ctx) => {
            const books = await this.financeBooks(
              p,
              ctx,
              'acc.trial-balance.view',
            );

            if (books.length === 0) return { pending: 0 };

            const q = db('acc_journal_entries as j')
              .withSchema(APP)
              .where('j.status', 'pending_approval')
              .whereIn(
                'j.book_branch_id',
                books.map((book) => book.id),
              );
            const tag = books.find((book) => book.tag)?.tag ?? null;

            if (tag) {
              void q.whereRaw(
                'EXISTS (SELECT 1 FROM app.acc_journal_lines l WHERE l.entry_id = j.id AND l.branch_id = ?)',
                [tag],
              );
            }

            const row = await q.first<{ n: number }>(
              db.raw('count(*)::int AS n'),
            );

            return { pending: n(row?.n) };
          },
        ),
        this.part(p, ['chq.check.view'], async (ctx) => {
          const books = await this.financeBooks(
            p,
            ctx,
            'acc.trial-balance.view',
          );
          const ids = books
            .filter((book) => book.tag === null)
            .map((book) => book.id);
          const from = ctx.today;
          const to = addDays(ctx.today, 6);
          const rows = ids.length
            ? await db('chq_issued_cheques as c')
                .withSchema(APP)
                .join('bnk_bank_accounts as ba', 'ba.id', 'c.bank_account_id')
                .where('c.status', 'pending')
                .whereIn('ba.branch_id', ids)
                .where('c.due_date', '<=', to)
                .groupByRaw('1, 2')
                .select<
                  {
                    overdue: boolean;
                    currency_code: string;
                    n: number;
                    amount: string;
                  }[]
                >(
                  db.raw('(c.due_date < ?::date) AS overdue', [from]),
                  'c.currency_code',
                  db.raw('count(*)::int AS n'),
                  db.raw('coalesce(sum(c.amount), 0) AS amount'),
                )
            : [];
          const due = rows.filter((row) => !row.overdue);

          return {
            due_count: due.reduce((sum, row) => sum + n(row.n), 0),
            due_totals: due.map((row) => ({
              currency_code: row.currency_code,
              amount: new Decimal(row.amount).toFixed(4),
            })),
            overdue_count: rows
              .filter((row) => row.overdue)
              .reduce((sum, row) => sum + n(row.n), 0),
            from,
            to,
          };
        }),
      ]);

    return {
      period: results ? results.period : null,
      balances,
      parties,
      results: results ? results.results : null,
      previous: results ? results.previous : null,
      trend,
      approvals,
      cheques,
    };
  }

  /* ------------------------------- staff ------------------------------- */

  private async staff(p: Parts): Promise<Record<string, unknown>> {
    const db = this.db();
    const first5 = <T>(rows: T[]): T[] => rows.slice(0, 5);
    const [
      scheduled,
      onShift,
      summaries,
      onLeave,
      pendingLeave,
      corrections,
      periods,
      week,
    ] = await Promise.all([
      this.part(p, ['att.shift.view'], async (ctx) => {
        const rows = await db('att_shift_assignments as s')
          .withSchema(APP)
          .join('hr_employees as e', 'e.id', 's.employee_id')
          .whereIn('s.branch_id', this.ids(ctx))
          .where('s.work_date', ctx.today)
          .groupBy('e.id', 'e.full_name')
          .orderBy('e.full_name')
          .select<{ id: string; full_name: string }[]>('e.id', 'e.full_name');

        return {
          count: rows.length,
          names: first5(rows).map((row) => row.full_name),
        };
      }),
      this.part(p, ['att.check_in.view'], async (ctx) => {
        const rows = await db('att_check_ins as c')
          .withSchema(APP)
          .join('hr_employees as e', 'e.id', 'c.employee_id')
          .whereIn('c.branch_id', this.ids(ctx))
          .where('c.work_date', ctx.today)
          .whereNull('c.voided_at')
          .orderBy('c.occurred_at')
          .select<
            {
              employee_id: string;
              full_name: string;
              direction: string;
              occurred_at: Date;
            }[]
          >('c.employee_id', 'e.full_name', 'c.direction', 'c.occurred_at');
        const byEmployee = new Map<string, typeof rows>();

        for (const row of rows) {
          byEmployee.set(row.employee_id, [
            ...(byEmployee.get(row.employee_id) ?? []),
            row,
          ]);
        }

        const people: { name: string; since: string; on_break: boolean }[] = [];
        let checkedIn = 0;

        for (const events of byEmployee.values()) {
          if (events.some((event) => event.direction === 'check_in')) {
            checkedIn += 1;
          }

          const last = events[events.length - 1];

          if (last.direction === 'check_out') continue;

          const lastOut = [...events]
            .reverse()
            .find((event) => event.direction === 'check_out');
          const start = events.find(
            (event) =>
              event.direction === 'check_in' &&
              (!lastOut || event.occurred_at > lastOut.occurred_at),
          );

          if (!start) continue;

          people.push({
            name: last.full_name,
            since: start.occurred_at.toISOString(),
            on_break: last.direction === 'break_start',
          });
        }

        people.sort((a, b) => a.since.localeCompare(b.since));

        return {
          checked_in_today: checkedIn,
          count: people.length,
          on_break: people.filter((person) => person.on_break).length,
          people: first5(people),
        };
      }),
      this.part(p, ['att.summary.view'], async (ctx) => {
        const rows = await db('att_daily_summaries as d')
          .withSchema(APP)
          .join('hr_employees as e', 'e.id', 'd.employee_id')
          .whereIn('d.branch_id', this.ids(ctx))
          .where('d.work_date', ctx.today)
          .select<
            {
              full_name: string;
              late_minutes: number;
              absent: boolean;
            }[]
          >(
            'e.full_name',
            'd.late_minutes',
            db.raw("('absent' = ANY(d.flags)) AS absent"),
          );
        const late = rows
          .filter((row) => row.late_minutes > 0)
          .sort((a, b) => b.late_minutes - a.late_minutes);
        const absent = rows
          .filter((row) => row.absent)
          .sort((a, b) => a.full_name.localeCompare(b.full_name));

        return {
          late: {
            count: late.length,
            people: first5(late).map((row) => ({
              name: row.full_name,
              minutes: row.late_minutes,
            })),
          },
          absent: {
            count: absent.length,
            names: first5(absent).map((row) => row.full_name),
          },
        };
      }),
      this.part(p, ['att.leave_ledger.view'], async (ctx) => {
        const rows = await db('att_leave_requests as r')
          .withSchema(APP)
          .join('hr_employees as e', 'e.id', 'r.employee_id')
          .join('att_leave_types as t', 't.id', 'r.leave_type_id')
          .whereIn('r.branch_id', this.ids(ctx))
          .where('r.status', 'approved')
          .where('r.start_date', '<=', ctx.today)
          .where('r.end_date', '>=', ctx.today)
          .orderBy('e.full_name')
          .select<
            {
              employee_id: string;
              full_name: string;
              leave_type: string;
              until: string;
            }[]
          >(
            'r.employee_id',
            'e.full_name',
            't.name as leave_type',
            db.raw("to_char(r.end_date, 'YYYY-MM-DD') AS until"),
          );
        const seen = new Set<string>();
        const unique = rows.filter((row) => {
          if (seen.has(row.employee_id)) return false;

          seen.add(row.employee_id);

          return true;
        });

        return {
          count: unique.length,
          people: first5(unique).map((row) => ({
            name: row.full_name,
            leave_type: row.leave_type,
            until: row.until,
          })),
        };
      }),
      this.part(p, ['att.leave_ledger.view'], async (ctx) => {
        const statuses = [
          ...(holds(p.user, 'att.leave_request.approve')
            ? ['pending_manager']
            : []),
          ...(holds(p.user, 'att.leave_request.hr_approve')
            ? ['pending_hr']
            : []),
        ];

        if (statuses.length === 0) return null;

        const count = async (table: string): Promise<number> => {
          const row = await db(`${table} as r`)
            .withSchema(APP)
            .whereIn('r.branch_id', this.ids(ctx))
            .whereIn('r.status', statuses)
            .first<{ n: number }>(db.raw('count(*)::int AS n'));

          return n(row?.n);
        };
        const [leave, short] = await Promise.all([
          count('att_leave_requests'),
          count('att_short_leave_requests'),
        ]);

        return { leave, short_leave: short };
      }),
      this.part(p, ['att.correction.approve'], async (ctx) => {
        const row = await db('att_correction_requests as r')
          .withSchema(APP)
          .where('r.status', 'pending_approval')
          .whereIn('r.branch_id', this.ids(ctx))
          .first<{ n: number }>(db.raw('count(*)::int AS n'));

        return { count: n(row?.n) };
      }),
      this.part(p, ['ses.shift.view'], async (ctx) => {
        const rows = await db('ses_shifts as s')
          .withSchema(APP)
          .join('pos_terminals as t', 't.id', 's.terminal_id')
          .whereIn('s.branch_id', this.ids(ctx))
          .where('s.status', 'open')
          .orderBy('t.name')
          .select<{ name: string }[]>('t.name');

        return {
          count: rows.length,
          terminals: first5(rows).map((row) => row.name),
        };
      }),
      this.part(p, ['att.summary.view'], async (ctx) => {
        const from = addDays(ctx.today, -6);
        const rows = await db('att_daily_summaries as d')
          .withSchema(APP)
          .whereIn('d.branch_id', this.ids(ctx))
          .whereBetween('d.work_date', [from, ctx.today])
          .groupByRaw('1')
          .select<
            { day: string; present: number; late: number; absent: number }[]
          >(
            db.raw("to_char(d.work_date, 'YYYY-MM-DD') AS day"),
            db.raw(
              "count(*) FILTER (WHERE NOT ('absent' = ANY(d.flags)) AND (d.first_check_in_at IS NOT NULL OR d.worked_minutes > 0))::int AS present",
            ),
            db.raw(
              "count(*) FILTER (WHERE NOT ('absent' = ANY(d.flags)) AND (d.first_check_in_at IS NOT NULL OR d.worked_minutes > 0) AND d.late_minutes > 0)::int AS late",
            ),
            db.raw(
              "count(*) FILTER (WHERE 'absent' = ANY(d.flags))::int AS absent",
            ),
          );

        return {
          complete: true,
          days: Array.from({ length: 7 }, (_, i) => {
            const date = addDays(from, i);
            const row = rows.find((item) => item.day === date);

            return {
              date,
              present: n(row?.present),
              late: n(row?.late),
              absent: n(row?.absent),
            };
          }),
        };
      }),
    ]);

    return {
      date: scheduled || onShift || summaries ? await this.dateOf(p) : null,
      scheduled,
      on_shift: onShift,
      late: summaries ? summaries.late : null,
      absent: summaries ? summaries.absent : null,
      on_leave: onLeave,
      pending_leave: pendingLeave,
      pending_corrections: corrections,
      open_work_periods: periods,
      attendance_7d: week,
    };
  }

  /* today in the time zone of the first branch the caller sees */
  private async dateOf(p: Parts): Promise<string | null> {
    return this.part(
      p,
      [...WIDGET_ACCESS.staff, ...WIDGET_ACCESS.customers],
      (ctx) => Promise.resolve(ctx.today),
    );
  }

  /* ----------------------------- customers ----------------------------- */

  private async customers(p: Parts): Promise<Record<string, unknown>> {
    const db = this.db();
    const query = p.query;
    const supplied = [query.from, query.to].filter(Boolean) as string[];

    if (
      (query.from && !query.to) ||
      (!query.from && query.to) ||
      supplied.some((day) => !isRealDate(day)) ||
      (query.from && query.to && query.from > query.to)
    ) {
      throw new UnprocessableEntityException({
        code: 'DASHBOARD_RANGE_INVALID',
        message: 'from and to must be real dates (YYYY-MM-DD) with from <= to.',
      });
    }

    const live = (q: Knex.QueryBuilder): Knex.QueryBuilder =>
      q.whereNull('c.merged_into').whereNull('c.anonymized_at');
    const [crm, loyalty, promotions] = await Promise.all([
      this.part(p, ['crm.customer.view'], async (ctx) => {
        /* customers are restaurant-wide: the branch only sets the day */
        const day = (column: string): string =>
          `(${column} AT TIME ZONE '${ctx.zone}')::date`;
        const from = addDays(ctx.today, -6);
        const [totals, perDay, top] = await Promise.all([
          live(db('crm_customers as c').withSchema(APP)).first<{
            total: number;
            today: number;
            period: number | null;
          }>(
            db.raw('count(*)::int AS total'),
            db.raw(
              `count(*) FILTER (WHERE ${day('c.created_at')} = ?::date)::int AS today`,
              [ctx.today],
            ),
            query.from && query.to
              ? db.raw(
                  `count(*) FILTER (WHERE ${day('c.created_at')} BETWEEN ?::date AND ?::date)::int AS period`,
                  [query.from, query.to],
                )
              : db.raw('NULL::int AS period'),
          ),
          live(db('crm_customers as c').withSchema(APP))
            .whereRaw(`${day('c.created_at')} BETWEEN ?::date AND ?::date`, [
              from,
              ctx.today,
            ])
            .groupByRaw('1')
            .select<{ day: string; n: number }[]>(
              db.raw(`to_char(${day('c.created_at')}, 'YYYY-MM-DD') AS day`),
              db.raw('count(*)::int AS n'),
            ),
          live(db('crm_customers as c').withSchema(APP))
            .where('c.lifetime_orders', '>', 0)
            .orderBy('c.lifetime_orders', 'desc')
            .limit(3)
            .select<{ name: string; orders: number }[]>(
              'c.name',
              'c.lifetime_orders as orders',
            ),
        ]);
        const total = n(totals?.total);

        return {
          total,
          read: total,
          complete: true,
          new_today: n(totals?.today),
          new_in_period:
            totals?.period === null || totals?.period === undefined
              ? null
              : n(totals.period),
          new_by_day: Array.from({ length: 7 }, (_, i) => {
            const date = addDays(from, i);

            return {
              date,
              count: n(perDay.find((row) => row.day === date)?.n),
            };
          }),
          top_by_orders: top.map((row) => ({
            name: row.name,
            orders: n(row.orders),
          })),
        };
      }),
      this.part(p, ['loy.reports'], async (ctx) => {
        const from = addDays(ctx.today, -6);
        const [members, rows] = await Promise.all([
          live(db('crm_customers as c').withSchema(APP))
            .where('c.loyalty_enrolled', true)
            .first<{ n: number }>(db.raw('count(*)::int AS n')),
          db('loy_point_transactions as t')
            .withSchema(APP)
            .join('branches as b', 'b.id', 't.branch_id')
            .whereIn('t.branch_id', this.ids(ctx))
            .whereRaw(
              '(t.created_at AT TIME ZONE b.timezone_code)::date BETWEEN ?::date AND ?::date',
              [from, ctx.today],
            )
            .whereIn('t.tx_type', ['earn', 'bonus', 'redeem'])
            .groupByRaw('1')
            .select<{ day: string; earned: string; redeemed: string }[]>(
              db.raw(
                "to_char((t.created_at AT TIME ZONE b.timezone_code)::date, 'YYYY-MM-DD') AS day",
              ),
              db.raw(
                "coalesce(sum(t.points) FILTER (WHERE t.tx_type IN ('earn','bonus')), 0) AS earned",
              ),
              db.raw(
                "coalesce(abs(sum(t.points) FILTER (WHERE t.tx_type = 'redeem')), 0) AS redeemed",
              ),
            ),
        ]);
        const days = Array.from({ length: 7 }, (_, i) => {
          const date = addDays(from, i);
          const row = rows.find((item) => item.day === date);

          return {
            date,
            earned: n(row?.earned),
            redeemed: n(row?.redeemed),
          };
        });
        const today = days[6];

        return {
          members: n(members?.n),
          points_earned: today.earned,
          points_redeemed: today.redeemed,
          by_day: days,
        };
      }),
      this.part(p, ['promotion.view'], async (ctx) => {
        const ids = this.ids(ctx);
        const base = db('prm_promotions as p')
          .withSchema(APP)
          .where('p.status', 'active')
          .whereRaw(
            `p.version_no = (SELECT max(v.version_no) FROM ${APP}.prm_promotions v WHERE v.code = p.code)`,
          )
          .where((builder) => {
            void builder
              .where('p.all_branches', true)
              .orWhereExists(
                db('prm_promotion_branches as pb')
                  .withSchema(APP)
                  .select(db.raw('1'))
                  .whereRaw('pb.promotion_id = p.id')
                  .andWhere('pb.scope_mode', 'include')
                  .whereIn('pb.branch_id', ids),
              );
          });
        const [count, rows] = await Promise.all([
          base.clone().first<{ n: number }>(db.raw('count(*)::int AS n')),
          base
            .clone()
            .orderBy('p.name_ar')
            .limit(3)
            .select<{ name_ar: string; name_en: string | null }[]>(
              'p.name_ar',
              'p.name_en',
            ),
        ]);

        return {
          active: n(count?.n),
          names: rows.map((row) => ({
            name_ar: row.name_ar,
            name_en: row.name_en,
          })),
        };
      }),
    ]);

    return {
      date: crm || loyalty || promotions ? await this.dateOf(p) : null,
      customers: crm,
      loyalty,
      promotions,
      /* no complaints table exists in this backend yet */
      complaints: null,
    };
  }
}

export interface Parts {
  user: AuthenticatedUserContext;
  query: WidgetQueryDto;
  branchId: string | null;
}
