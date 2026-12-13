import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import {
  applyBranchScope,
  assertBranchInScope,
  isBranchInScope,
} from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { PermissionGuard } from '../../../auth/guards/permission.guard';
import { DatabaseService } from '../../../database/database.service';
import { ApprovalsService } from '../../approvals/approvals.service';
import { TaxConfigService } from '../../tax/tax-config.service';
import { holds, resolveScope } from '../dashboard-access';

const APP = 'app';

interface Found {
  count: number;
  since?: Date | string | null;
  breakdown?: { key: string; count: number }[];
  severity: 'critical' | 'warning' | 'info';
}

interface Ctx {
  user: AuthenticatedUserContext;
  scope: DataScope;
  branchId: string | null;
  zone: string;
}

interface Rule {
  key: string;
  anyOf: string[];
  allOf: string[];
  run: (ctx: Ctx) => Promise<Found | null>;
}

interface Row {
  n: number;
  since: Date | string | null;
}

const safeZone = (zone: string): string =>
  zone.replace(/[^A-Za-z0-9_/+-]/g, '');

const iso = (value: Date | string | null | undefined): string | undefined => {
  if (!value) return undefined;

  const date = value instanceof Date ? value : new Date(value);

  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
};

/*
 * GET /dashboard/attention (D3): one counter per kind of work that waits for
 * the caller. A kind he may not see, whose source failed, or whose count is 0
 * is not in the list.
 */
@Injectable()
export class DashboardAttentionService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly guard: PermissionGuard,
    private readonly approvals: ApprovalsService,
    private readonly tax: TaxConfigService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  private readonly rules: Rule[] = [
    {
      key: 'tax_not_ready',
      anyOf: ['tax.config.view', 'tax.config.configure'],
      allOf: [],
      run: (ctx) => this.taxNotReady(ctx),
    },
    {
      key: 'online_awaiting',
      anyOf: ['drc.order.view', 'drc.order.manage'],
      allOf: [],
      run: (ctx) => this.onlineAwaiting(ctx),
    },
    {
      key: 'einvoice_rejected',
      anyOf: ['ein.document.view'],
      allOf: [],
      run: (ctx) => this.einvoiceRejected(ctx),
    },
    {
      key: 'bookings_late',
      anyOf: ['drc.reservation.manage'],
      allOf: [],
      run: (ctx) => this.bookingsLate(ctx),
    },
    {
      key: 'kiosk_awaiting_payment',
      anyOf: ['pos.kiosk.view', 'pos.kiosk.manage'],
      allOf: [],
      run: (ctx) => this.kioskAwaiting(ctx),
    },
    {
      key: 'approvals_pending',
      anyOf: [],
      allOf: [],
      run: (ctx) => this.approvalsPending(ctx),
    },
    {
      key: 'cash_variance',
      anyOf: ['dashboard.operations.view'],
      allOf: ['ses.session.view'],
      run: (ctx) => this.cashVariance(ctx),
    },
    {
      key: 'low_stock',
      anyOf: ['inv.reorder_alert.view'],
      allOf: [],
      run: (ctx) => this.lowStock(ctx),
    },
    {
      key: 'expiring_batches',
      anyOf: ['inv.batch.view'],
      allOf: [],
      run: (ctx) => this.expiringBatches(ctx),
    },
    {
      key: 'transfer_requests',
      anyOf: ['trf.transfer_request.approve'],
      allOf: ['trf.transfer_request.view'],
      run: (ctx) => this.transferRequests(ctx),
    },
    {
      key: 'purchase_requests',
      anyOf: ['pur.request.approve'],
      allOf: ['pur.request.view'],
      run: (ctx) =>
        this.simple(
          ctx,
          'pur_purchase_requests',
          'p.branch_id',
          'p',
          'warning',
        ),
    },
    {
      key: 'purchase_orders',
      anyOf: ['pur.order.approve'],
      allOf: ['pur.order.view'],
      run: (ctx) =>
        this.simple(ctx, 'pur_purchase_orders', 'p.branch_id', 'p', 'warning'),
    },
    {
      key: 'supplier_invoices_due',
      anyOf: ['pur.invoice.view'],
      allOf: [],
      run: (ctx) => this.invoicesDue(ctx),
    },
    {
      key: 'leave_requests',
      anyOf: ['att.leave_request.approve', 'att.leave_request.hr_approve'],
      allOf: ['att.leave_ledger.view'],
      run: (ctx) => this.leaveRequests(ctx),
    },
    {
      key: 'attendance_corrections',
      anyOf: ['att.correction.approve'],
      allOf: [],
      run: (ctx) => this.corrections(ctx),
    },
  ];

  async attention(
    branchId: string | null,
    user: AuthenticatedUserContext,
  ): Promise<{ generated_at: string; items: Record<string, unknown>[] }> {
    /* the kinds this caller may see, each with the branches of its code */
    const allowed: { rule: Rule; scope: DataScope }[] = [];

    for (const rule of this.rules) {
      const held = rule.anyOf.filter((code) => holds(user, code));

      if (rule.anyOf.length > 0 && held.length === 0) continue;

      if (!rule.allOf.every((code) => holds(user, code))) continue;

      try {
        const scope =
          rule.anyOf.length > 0
            ? resolveScope(this.guard, user, held)
            : { all_branches: true, branch_ids: [], excluded_branch_ids: [] };

        allowed.push({ rule, scope });
      } catch {
        /* denied on every branch: not for this caller */
      }
    }

    if (branchId) {
      const union: DataScope = allowed.some((entry) => entry.scope.all_branches)
        ? { all_branches: true, branch_ids: [], excluded_branch_ids: [] }
        : {
            all_branches: false,
            branch_ids: [
              ...new Set(allowed.flatMap((entry) => entry.scope.branch_ids)),
            ],
            excluded_branch_ids: [],
          };

      if (allowed.length > 0) assertBranchInScope(union, branchId);
    }

    const zone = await this.zoneOf(branchId, allowed[0]?.scope);
    const results = await Promise.all(
      allowed.map(async ({ rule, scope }) => {
        if (branchId && !isBranchInScope(scope, branchId)) return null;

        try {
          const found = await rule.run({ user, scope, branchId, zone });

          if (!found || found.count <= 0) return null;

          const item: Record<string, unknown> = {
            key: rule.key,
            count: found.count,
            severity: found.severity,
          };
          const since = iso(found.since);

          if (since) item.since = since;

          const breakdown = (found.breakdown ?? []).filter(
            (part) => part.count > 0,
          );

          if (breakdown.length > 0) item.breakdown = breakdown;

          return item;
        } catch {
          /* a failing source drops only its own kind */
          return null;
        }
      }),
    );

    return {
      generated_at: new Date().toISOString(),
      items: results.filter(
        (item): item is Record<string, unknown> => item !== null,
      ),
    };
  }

  /* ------------------------------ helpers ------------------------------ */

  private async zoneOf(
    branchId: string | null,
    scope: DataScope | undefined,
  ): Promise<string> {
    const q = this.db()('branches as b')
      .withSchema(APP)
      .select<{ timezone_code: string }[]>('b.timezone_code')
      .orderBy('b.name')
      .limit(1);

    if (branchId) {
      void q.where('b.id', branchId);
    } else if (scope && !scope.all_branches) {
      void q.whereIn('b.id', scope.branch_ids);
    }

    const rows = await q;

    return safeZone(rows[0]?.timezone_code ?? 'UTC');
  }

  private async today(zone: string): Promise<string> {
    const result = await this.db().raw<{ rows: { d: string }[] }>(
      `SELECT to_char(now() AT TIME ZONE '${zone}', 'YYYY-MM-DD') AS d`,
    );

    return result.rows[0].d;
  }

  private scoped(q: Knex.QueryBuilder, column: string, ctx: Ctx): void {
    if (ctx.branchId) {
      void q.where(column, ctx.branchId);
    } else {
      applyBranchScope(q, column, ctx.scope);
    }
  }

  private n(row: Row | undefined): number {
    return Number(row?.n ?? 0);
  }

  /* ------------------------------- kinds ------------------------------- */

  private async taxNotReady(ctx: Ctx): Promise<Found | null> {
    /* the tax setup is a restaurant-level screen */
    if (!ctx.scope.all_branches) return null;

    const status = await this.tax.setupStatus();

    if (status.ready) return null;

    const blocking = (
      status.issues as unknown as { severity: string; branch_id?: string }[]
    ).filter(
      (issue) =>
        issue.severity !== 'warning' &&
        (!ctx.branchId || !issue.branch_id || issue.branch_id === ctx.branchId),
    );

    return { count: Math.max(1, blocking.length), severity: 'critical' };
  }

  private async onlineAwaiting(ctx: Ctx): Promise<Found> {
    const q = this.db()('drc_orders as d')
      .withSchema(APP)
      .where('d.status', 'placed')
      .whereNull('d.accepted_at');

    this.scoped(q, 'd.branch_id', ctx);

    const row = await q.first<Row>(
      this.db().raw('count(*)::int AS n'),
      this.db().raw('min(d.created_at) AS since'),
    );

    return { count: this.n(row), since: row?.since, severity: 'critical' };
  }

  private async einvoiceRejected(ctx: Ctx): Promise<Found> {
    const q = this.db()('ein_documents as e')
      .withSchema(APP)
      .where('e.status', 'rejected');

    this.scoped(q, 'e.branch_id', ctx);

    const row = await q.first<Row>(
      this.db().raw('count(*)::int AS n'),
      this.db().raw(
        'min(coalesce(e.updated_at, e.submitted_at, e.created_at)) AS since',
      ),
    );

    return { count: this.n(row), since: row?.since, severity: 'critical' };
  }

  private async bookingsLate(ctx: Ctx): Promise<Found> {
    const db = this.db();
    const q = db('drc_reservations as r')
      .withSchema(APP)
      .join('branches as b', 'b.id', 'r.branch_id')
      .where('r.status', 'booked')
      .whereRaw(
        '(r.starts_at AT TIME ZONE b.timezone_code)::date = (now() AT TIME ZONE b.timezone_code)::date',
      )
      .whereRaw(
        "r.starts_at < now() - (greatest(10, coalesce(r.late_minutes, 0)) * interval '1 minute')",
      );

    this.scoped(q, 'r.branch_id', ctx);

    const row = await q.first<Row>(
      db.raw('count(*)::int AS n'),
      db.raw('min(r.starts_at) AS since'),
    );

    return { count: this.n(row), since: row?.since, severity: 'warning' };
  }

  private async kioskAwaiting(ctx: Ctx): Promise<Found> {
    const q = this.db()('qr_kiosk_orders as k')
      .withSchema(APP)
      .where('k.status', 'awaiting_payment');

    this.scoped(q, 'k.branch_id', ctx);

    const row = await q.first<Row>(
      this.db().raw('count(*)::int AS n'),
      this.db().raw('min(k.created_at) AS since'),
    );

    return { count: this.n(row), since: row?.since, severity: 'warning' };
  }

  private async approvalsPending(ctx: Ctx): Promise<Found> {
    const inbox = await this.approvals.inbox(
      ApprovalsService.actorFrom(ctx.user),
    );
    const rows = ctx.branchId
      ? inbox.filter((row) => row.branch_id === ctx.branchId)
      : inbox;
    const parts = new Map<string, number>();
    let since: Date | string | null = null;
    const older = (value: Date | string | null): void => {
      if (value && (!since || new Date(value) < new Date(since))) since = value;
    };

    for (const row of rows) {
      parts.set(row.document_type, (parts.get(row.document_type) ?? 0) + 1);
      older(row.submitted_at);
    }

    /* journal entries only for who can approve them */
    if (holds(ctx.user, 'acc.journal-entry.approve')) {
      try {
        const scope = resolveScope(this.guard, ctx.user, [
          'acc.journal-entry.approve',
        ]);
        const q = this.db()('acc_journal_entries as j')
          .withSchema(APP)
          .where('j.status', 'pending_approval');

        if (ctx.branchId) {
          void q.where('j.book_branch_id', ctx.branchId);
        } else {
          applyBranchScope(q, 'j.book_branch_id', scope);
        }

        const row = await q.first<Row>(
          this.db().raw('count(*)::int AS n'),
          this.db().raw('min(coalesce(j.submitted_at, j.created_at)) AS since'),
        );

        if (this.n(row) > 0) {
          parts.set('journal_entry', this.n(row));
          older(row?.since ?? null);
        }
      } catch {
        /* journal entries are not available to this caller */
      }
    }

    const breakdown = [...parts.entries()].map(([key, count]) => ({
      key,
      count,
    }));

    return {
      count: breakdown.reduce((sum, part) => sum + part.count, 0),
      since,
      breakdown,
      severity: 'warning',
    };
  }

  private async cashVariance(ctx: Ctx): Promise<Found> {
    const db = this.db();
    const q = db('ses_variances as v')
      .withSchema(APP)
      .join('ses_cash_sessions as cs', 'cs.id', 'v.cash_session_id')
      .join('ses_shifts as sh', 'sh.id', 'cs.shift_id')
      .join('branches as b', 'b.id', 'cs.branch_id')
      .where('v.variance_status', 'flagged')
      .whereRaw(
        'sh.business_date = (now() AT TIME ZONE b.timezone_code)::date',
      );

    this.scoped(q, 'cs.branch_id', ctx);

    const row = await q.first<Row>(
      db.raw('count(*)::int AS n'),
      db.raw('min(cs.closed_at) AS since'),
    );

    return { count: this.n(row), since: row?.since, severity: 'warning' };
  }

  private async lowStock(ctx: Ctx): Promise<Found> {
    const db = this.db();
    /* no stored severity: by how far below the reorder level the stock is */
    const q = db('inv_reorder_alerts as a')
      .withSchema(APP)
      .where('a.status', 'open');

    this.scoped(q, 'a.branch_id', ctx);

    const rows = await q
      .groupByRaw('1')
      .select<{ sev: string; n: number; since: Date | null }[]>(
        db.raw(
          `CASE WHEN a.current_qty <= a.reorder_level * 0.25 THEN 'critical'
                WHEN a.current_qty <= a.reorder_level * 0.5 THEN 'high'
                ELSE 'normal' END AS sev`,
        ),
        db.raw('count(*)::int AS n'),
        db.raw('min(a.triggered_at) AS since'),
      );
    let since: Date | null = null;

    for (const row of rows) {
      if (row.since && (!since || row.since < since)) since = row.since;
    }

    return {
      count: rows.reduce((sum, row) => sum + Number(row.n), 0),
      since,
      breakdown: ['critical', 'high', 'normal'].map((key) => ({
        key,
        count: Number(rows.find((row) => row.sev === key)?.n ?? 0),
      })),
      severity: 'warning',
    };
  }

  private async expiringBatches(ctx: Ctx): Promise<Found> {
    const db = this.db();
    const today = await this.today(ctx.zone);
    const settings = await db('inv_settings')
      .withSchema(APP)
      .first<{ near_expiry_alert_days: number } | undefined>(
        'near_expiry_alert_days',
      );
    const days = settings?.near_expiry_alert_days ?? 30;
    const grouped = db('inv_stock_movements as m')
      .withSchema(APP)
      .join('inv_batches as b', 'b.id', 'm.batch_id')
      .where('b.is_blocked', false);

    this.scoped(grouped, 'm.branch_id', ctx);

    void grouped
      .groupBy('b.id', 'm.warehouse_id', 'm.branch_id', 'b.expiry_date')
      .havingRaw(
        'sum(m.qty_signed) > 0 AND b.expiry_date <= (?::date + ?::int)',
        [today, days],
      )
      .select('b.expiry_date');

    const row = await db
      .from(grouped.as('x'))
      .first<{ n: number; expired: number }>(
        db.raw('count(*)::int AS n'),
        db.raw(
          'count(*) FILTER (WHERE x.expiry_date < ?::date)::int AS expired',
          [today],
        ),
      );
    const total = Number(row?.n ?? 0);
    const expired = Number(row?.expired ?? 0);

    return {
      count: total,
      breakdown: [
        { key: 'near_expiry', count: total - expired },
        { key: 'expired', count: expired },
      ],
      severity: expired > 0 ? 'critical' : 'warning',
    };
  }

  private async transferRequests(ctx: Ctx): Promise<Found> {
    const db = this.db();
    const q = db('trf_transfers as t')
      .withSchema(APP)
      .where('t.status', 'pending_approval');

    if (ctx.branchId) {
      const id = ctx.branchId;

      void q.where((builder) => {
        void builder
          .where('t.source_branch_id', id)
          .orWhere('t.destination_branch_id', id);
      });
    } else if (!ctx.scope.all_branches) {
      const ids = ctx.scope.branch_ids;

      void q.where((builder) => {
        void builder
          .whereIn('t.source_branch_id', ids)
          .orWhereIn('t.destination_branch_id', ids);
      });
    }

    const row = await q.first<Row>(
      db.raw('count(*)::int AS n'),
      db.raw('min(coalesce(t.submitted_at, t.created_at)) AS since'),
    );

    return { count: this.n(row), since: row?.since, severity: 'warning' };
  }

  /* pending_approval documents of one table with a branch column */
  private async simple(
    ctx: Ctx,
    table: string,
    column: string,
    alias: string,
    severity: Found['severity'],
  ): Promise<Found> {
    const db = this.db();
    const q = db(`${table} as ${alias}`)
      .withSchema(APP)
      .where(`${alias}.status`, 'pending_approval');

    this.scoped(q, column, ctx);

    const row = await q.first<Row>(
      db.raw('count(*)::int AS n'),
      db.raw(
        `min(coalesce(${alias}.submitted_at, ${alias}.created_at)) AS since`,
      ),
    );

    return { count: this.n(row), since: row?.since, severity };
  }

  private async invoicesDue(ctx: Ctx): Promise<Found> {
    const db = this.db();
    const today = await this.today(ctx.zone);
    const q = db('pur_invoices as i')
      .withSchema(APP)
      .where('i.status', 'posted')
      .whereRaw(
        '(i.total - i.paid_amount - coalesce(i.credited_amount, 0)) > 0',
      )
      .whereRaw('i.due_date <= (?::date + 7)', [today]);

    this.scoped(q, 'i.branch_id', ctx);

    const row = await q.first<{
      overdue: number;
      soon: number;
      since: string | null;
    }>(
      db.raw('count(*) FILTER (WHERE i.due_date < ?::date)::int AS overdue', [
        today,
      ]),
      db.raw('count(*) FILTER (WHERE i.due_date >= ?::date)::int AS soon', [
        today,
      ]),
      db.raw('min(i.due_date) FILTER (WHERE i.due_date < ?::date) AS since', [
        today,
      ]),
    );
    const overdue = Number(row?.overdue ?? 0);
    const soon = Number(row?.soon ?? 0);

    return {
      count: overdue + soon,
      since: overdue > 0 ? row?.since : null,
      breakdown: [
        { key: 'overdue', count: overdue },
        { key: 'due_soon', count: soon },
      ],
      severity: overdue > 0 ? 'warning' : 'info',
    };
  }

  private async leaveRequests(ctx: Ctx): Promise<Found> {
    const db = this.db();
    const statuses: string[] = [];

    if (holds(ctx.user, 'att.leave_request.approve')) {
      statuses.push('pending_manager');
    }

    if (holds(ctx.user, 'att.leave_request.hr_approve')) {
      statuses.push('pending_hr');
    }

    const q = db('att_leave_requests as r')
      .withSchema(APP)
      .whereIn('r.status', statuses);

    this.scoped(q, 'r.branch_id', ctx);

    const rows = await q
      .groupBy('r.status')
      .select<{ status: string; n: number; since: Date | null }[]>(
        'r.status',
        db.raw('count(*)::int AS n'),
        db.raw('min(r.created_at) AS since'),
      );
    let since: Date | null = null;

    for (const row of rows) {
      if (row.since && (!since || row.since < since)) since = row.since;
    }

    return {
      count: rows.reduce((sum, row) => sum + Number(row.n), 0),
      since,
      breakdown: statuses.map((key) => ({
        key,
        count: Number(rows.find((row) => row.status === key)?.n ?? 0),
      })),
      severity: 'info',
    };
  }

  private async corrections(ctx: Ctx): Promise<Found> {
    const db = this.db();
    const q = db('att_correction_requests as c')
      .withSchema(APP)
      .where('c.status', 'pending_approval');

    this.scoped(q, 'c.branch_id', ctx);

    const row = await q.first<Row>(
      db.raw('count(*)::int AS n'),
      db.raw('min(c.created_at) AS since'),
    );

    return { count: this.n(row), since: row?.since, severity: 'info' };
  }
}
