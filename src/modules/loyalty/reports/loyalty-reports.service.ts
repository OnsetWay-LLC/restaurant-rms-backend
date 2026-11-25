import { Injectable, NotFoundException } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';
import { toCsv } from '../common/loyalty-util';
import type { ReportQueryDto } from '../dto/loyalty.dto';
import { LOYALTY_APP as APP } from '../loyalty.types';
import { LoyaltySettingsService } from '../settings/loyalty-settings.service';

export type Bind = string | number | null;

/* one shape for every report, so JSON and CSV come from the same data */
export interface ReportResult {
  report: string;
  period: { from: string; to: string };
  branch_id: string | null;
  summary: Record<string, unknown>;
  columns: string[];
  rows: Record<string, unknown>[];
}

export function reportToCsv(result: ReportResult): string {
  return toCsv(result.columns, result.rows);
}

/*
 * LOY reports (loy.reports; the customer statement needs loy.view).
 * Period = whole days [from, to]; default is the current month.
 */
@Injectable()
export class LoyaltyReportsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly settings: LoyaltySettingsService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  private async rows<T>(sql: string, bindings: Bind[]): Promise<T[]> {
    const result = await this.db().raw<{ rows: T[] }>(sql, bindings);

    return result.rows;
  }

  private async period(
    query: Pick<ReportQueryDto, 'from' | 'to'>,
  ): Promise<{ from: string; to: string }> {
    const [row] = await this.rows<{ f: string; t: string }>(
      `SELECT COALESCE(?::date, date_trunc('month', now())::date)::text AS f,
              COALESCE(?::date, now()::date)::text AS t`,
      [query.from ?? null, query.to ?? null],
    );

    return { from: row.f, to: row.t };
  }

  /* ----------------------------- movement ---------------------------- */

  /* opening + movements = closing (FR-LOY report 1) */
  async movement(query: ReportQueryDto): Promise<ReportResult> {
    const period = await this.period(query);
    const branch = query.branch_id ?? null;
    const [opening] = await this.rows<{ points: string; value: string }>(
      `SELECT COALESCE(SUM(points), 0)::text AS points,
              COALESCE(SUM(value_amount), 0)::text AS value
         FROM ${APP}.loy_point_transactions
        WHERE created_at < ?::date AND (?::uuid IS NULL OR branch_id = ?::uuid)`,
      [period.from, branch, branch],
    );
    const moves = await this.rows<{
      tx_type: string;
      count: string;
      points: string;
      value: string;
    }>(
      `SELECT tx_type, COUNT(*)::text AS count,
              SUM(points)::text AS points, SUM(value_amount)::text AS value
         FROM ${APP}.loy_point_transactions
        WHERE created_at >= ?::date AND created_at < (?::date + 1)
          AND (?::uuid IS NULL OR branch_id = ?::uuid)
        GROUP BY tx_type ORDER BY tx_type`,
      [period.from, period.to, branch, branch],
    );
    const moved = moves.reduce((sum, row) => sum + Number(row.points), 0);
    const movedValue = moves.reduce(
      (sum, row) => sum.plus(row.value),
      new Decimal(0),
    );

    return {
      report: 'points_movement',
      period,
      branch_id: branch,
      summary: {
        opening_points: Number(opening.points),
        opening_value: new Decimal(opening.value).toFixed(3),
        movement_points: moved,
        movement_value: movedValue.toFixed(3),
        closing_points: Number(opening.points) + moved,
        closing_value: new Decimal(opening.value).plus(movedValue).toFixed(3),
      },
      columns: ['tx_type', 'count', 'points', 'value'],
      rows: moves.map((row) => ({
        tx_type: row.tx_type,
        count: Number(row.count),
        points: Number(row.points),
        value: new Decimal(row.value).toFixed(3),
      })),
    };
  }

  /* ---------------------------- reconciliation ----------------------- */

  /*
   * GL 2104005 of each branch book against the live points (Σ remaining ×
   * unit value of the lots of that branch). The simple method keeps no
   * liability, so there is nothing to compare.
   */
  async reconciliation(query: ReportQueryDto): Promise<ReportResult> {
    const core = await this.settings.current();
    const branch = query.branch_id ?? null;
    const gl = await this.rows<{ branch_id: string; gl: string }>(
      `SELECT a.book_branch_id AS branch_id,
              COALESCE(SUM(l.credit - l.debit), 0)::text AS gl
         FROM ${APP}.acc_accounts a
         LEFT JOIN ${APP}.acc_journal_lines l ON l.account_id = a.id
         LEFT JOIN ${APP}.acc_journal_entries e
                ON e.id = l.entry_id AND e.status IN ('posted', 'reversed')
        WHERE a.code = '2104005'
          AND (?::uuid IS NULL OR a.book_branch_id = ?::uuid)
          AND (l.id IS NULL OR e.id IS NOT NULL)
        GROUP BY a.book_branch_id`,
      [branch, branch],
    );
    const lots = await this.rows<{
      branch_id: string;
      points: string;
      value: string;
    }>(
      `SELECT branch_id, SUM(points_remaining)::text AS points,
              SUM(points_remaining * unit_value)::text AS value
         FROM ${APP}.loy_point_lots
        WHERE points_remaining > 0 AND expired_at IS NULL
          AND (?::uuid IS NULL OR branch_id = ?::uuid)
        GROUP BY branch_id`,
      [branch, branch],
    );
    const names = await this.rows<{ id: string; name: string }>(
      `SELECT id, name FROM ${APP}.branches`,
      [],
    );
    const nameOf = new Map(names.map((row) => [row.id, row.name]));
    const ids = new Set<string>([
      ...gl.map((row) => row.branch_id),
      ...lots.map((row) => row.branch_id),
    ]);
    const rows: Record<string, unknown>[] = [];
    let mismatches = 0;

    for (const id of ids) {
      const book = new Decimal(gl.find((row) => row.branch_id === id)?.gl ?? 0);
      const live = new Decimal(
        lots.find((row) => row.branch_id === id)?.value ?? 0,
      );
      const diff = book.minus(live);
      const ok =
        core.accounting_method === 'simple' ||
        diff.abs().lte(new Decimal('0.005'));

      if (!ok) mismatches += 1;

      rows.push({
        branch_id: id,
        branch: nameOf.get(id) ?? id,
        gl_2104005: book.toFixed(3),
        points: Number(lots.find((row) => row.branch_id === id)?.points ?? 0),
        points_value: live.toFixed(3),
        difference: diff.toFixed(3),
        ok,
      });
    }

    return {
      report: 'liability_reconciliation',
      period: await this.period({}),
      branch_id: branch,
      summary: {
        accounting_method: core.accounting_method,
        applicable: core.accounting_method === 'deferred',
        mismatched_branches: mismatches,
        note: 'Amounts are compared in the restaurant currency; a branch in another currency can differ by the exchange rate.',
      },
      columns: [
        'branch',
        'gl_2104005',
        'points',
        'points_value',
        'difference',
        'ok',
      ],
      rows,
    };
  }

  /* ----------------------------- statement --------------------------- */

  async statement(
    customerId: string,
    query: ReportQueryDto,
  ): Promise<ReportResult> {
    const customer = await this.db()('crm_customers')
      .withSchema(APP)
      .where({ id: customerId })
      .select<{ id: string; name: string }[]>('id', 'name')
      .first();

    if (!customer) {
      throw new NotFoundException({
        code: 'CRM_CUSTOMER_NOT_FOUND',
        message: 'Customer was not found.',
      });
    }

    const period = await this.period(query);
    const [opening] = await this.rows<{ points: string }>(
      `SELECT COALESCE(SUM(points), 0)::text AS points
         FROM ${APP}.loy_point_transactions
        WHERE customer_id = ? AND created_at < ?::date`,
      [customerId, period.from],
    );
    const items = await this.rows<{
      created_at: Date;
      tx_type: string;
      points: number;
      value_amount: string;
      balance_after: number;
      branch_id: string;
      invoice_id: string | null;
      reason: string | null;
    }>(
      `SELECT created_at, tx_type, points, value_amount::text, balance_after,
              branch_id, invoice_id, reason
         FROM ${APP}.loy_point_transactions
        WHERE customer_id = ? AND created_at >= ?::date AND created_at < (?::date + 1)
        ORDER BY created_at ASC, id ASC`,
      [customerId, period.from, period.to],
    );
    const moved = items.reduce((sum, row) => sum + row.points, 0);

    return {
      report: 'customer_statement',
      period,
      branch_id: null,
      summary: {
        customer_id: customerId,
        name: customer.name,
        opening_points: Number(opening.points),
        movement_points: moved,
        closing_points: Number(opening.points) + moved,
      },
      columns: [
        'created_at',
        'tx_type',
        'points',
        'value_amount',
        'balance_after',
        'branch_id',
        'invoice_id',
        'reason',
      ],
      rows: items,
    };
  }

  /* ----------------------------- exceptions -------------------------- */

  async exceptions(query: ReportQueryDto): Promise<ReportResult> {
    const period = await this.period(query);
    const branch = query.branch_id ?? null;
    const adjustments = await this.rows<{
      at: Date;
      customer_id: string;
      branch_id: string;
      detail: string;
    }>(
      `SELECT requested_at AS at, customer_id, branch_id,
              ('adjust ' || points || ' (' || status || '): ' || reason) AS detail
         FROM ${APP}.loy_adjustments
        WHERE requested_at >= ?::date AND requested_at < (?::date + 1)
          AND (?::uuid IS NULL OR branch_id = ?::uuid)`,
      [period.from, period.to, branch, branch],
    );
    const negative = await this.rows<{ customer_id: string; balance: number }>(
      `SELECT customer_id, balance FROM ${APP}.loy_balances WHERE balance < 0`,
      [],
    );
    const events = await this.rows<{
      at: Date;
      event_type: string;
      customer_id: string | null;
      branch_id: string | null;
      payload: unknown;
    }>(
      `SELECT created_at AS at, event_type, customer_id, branch_id, payload
         FROM ${APP}.loy_events
        WHERE created_at >= ?::date AND created_at < (?::date + 1)
          AND (?::uuid IS NULL OR branch_id = ?::uuid)
          AND event_type IN ('same_day_invoices', 'duplicate_usage', 'negative_balance',
                             'giftcard_pin_lockout')`,
      [period.from, period.to, branch, branch],
    );
    const wrong = await this.rows<{
      customer_id: string;
      order_id: string | null;
      branch_id: string | null;
      wrong: string;
      last_at: Date;
    }>(
      `SELECT customer_id, order_id, branch_id, COUNT(*)::text AS wrong,
              MAX(created_at) AS last_at
         FROM ${APP}.loy_redeem_attempts
        WHERE success = false AND created_at >= ?::date AND created_at < (?::date + 1)
          AND (?::uuid IS NULL OR branch_id = ?::uuid)
        GROUP BY customer_id, order_id, branch_id`,
      [period.from, period.to, branch, branch],
    );
    const rows: Record<string, unknown>[] = [
      ...adjustments.map((row) => ({
        kind: 'manual_adjustment',
        at: row.at,
        customer_id: row.customer_id,
        branch_id: row.branch_id,
        detail: row.detail,
      })),
      ...negative.map((row) => ({
        kind: 'negative_balance',
        at: null,
        customer_id: row.customer_id,
        branch_id: null,
        detail: `balance ${row.balance}`,
      })),
      ...events.map((row) => ({
        kind: row.event_type,
        at: row.at,
        customer_id: row.customer_id,
        branch_id: row.branch_id,
        detail: row.payload,
      })),
      ...wrong.map((row) => ({
        kind: 'wrong_pin_attempts',
        at: row.last_at,
        customer_id: row.customer_id,
        branch_id: row.branch_id,
        detail: `${row.wrong} wrong attempts${row.order_id ? ` on order ${row.order_id}` : ''}`,
      })),
    ];

    return {
      report: 'exceptions',
      period,
      branch_id: branch,
      summary: {
        manual_adjustments: adjustments.length,
        negative_balances: negative.length,
        alerts: events.length,
        wrong_pin_groups: wrong.length,
      },
      columns: ['kind', 'at', 'customer_id', 'branch_id', 'detail'],
      rows,
    };
  }

  /* ------------------------------ expiring --------------------------- */

  /* points that will expire, month by month */
  async expiringByMonth(query: ReportQueryDto): Promise<ReportResult> {
    const branch = query.branch_id ?? null;
    const rows = await this.rows<{
      month: string;
      customers: string;
      points: string;
      value: string;
    }>(
      `SELECT to_char(date_trunc('month', expires_at), 'YYYY-MM') AS month,
              COUNT(DISTINCT customer_id)::text AS customers,
              SUM(points_remaining)::text AS points,
              SUM(points_remaining * unit_value)::text AS value
         FROM ${APP}.loy_point_lots
        WHERE points_remaining > 0 AND expired_at IS NULL
          AND (?::uuid IS NULL OR branch_id = ?::uuid)
        GROUP BY 1 ORDER BY 1`,
      [branch, branch],
    );

    return {
      report: 'expiring_by_month',
      period: await this.period({}),
      branch_id: branch,
      summary: {
        total_points: rows.reduce((sum, row) => sum + Number(row.points), 0),
      },
      columns: ['month', 'customers', 'points', 'value'],
      rows: rows.map((row) => ({
        month: row.month,
        customers: Number(row.customers),
        points: Number(row.points),
        value: new Decimal(row.value).toFixed(3),
      })),
    };
  }

  /* the customers to remind (the sending itself belongs to MKT) */
  async expiringCustomers(
    query: ReportQueryDto & { within_days?: number },
  ): Promise<ReportResult> {
    const settings = await this.settings.current();
    const days = query.within_days ?? settings.reminder_days;
    const branch = query.branch_id ?? null;
    const rows = await this.rows<{
      customer_id: string;
      name: string;
      phone: string;
      points: string;
      first_expiry: Date;
    }>(
      `SELECT c.id AS customer_id, c.name, c.phone,
              SUM(l.points_remaining)::text AS points, MIN(l.expires_at) AS first_expiry
         FROM ${APP}.loy_point_lots l
         JOIN ${APP}.crm_customers c ON c.id = l.customer_id
        WHERE l.points_remaining > 0 AND l.expired_at IS NULL
          AND l.expires_at > now() AND l.expires_at <= now() + make_interval(days => ?)
          AND c.loyalty_enrolled AND c.anonymized_at IS NULL
          AND (?::uuid IS NULL OR l.branch_id = ?::uuid)
        GROUP BY c.id, c.name, c.phone
        ORDER BY MIN(l.expires_at) ASC
        LIMIT ?`,
      [days, branch, branch, query.limit ?? 1000],
    );

    return {
      report: 'expiring_customers',
      period: await this.period({}),
      branch_id: branch,
      summary: { within_days: days, customers: rows.length },
      columns: ['customer_id', 'name', 'phone', 'points', 'first_expiry'],
      rows: rows.map((row) => ({ ...row, points: Number(row.points) })),
    };
  }

  /* ------------------------ members / tiers / absentees -------------- */

  async membersVsNonMembers(query: ReportQueryDto): Promise<ReportResult> {
    const period = await this.period(query);
    const branch = query.branch_id ?? null;
    const rows = await this.rows<{
      grp: string;
      invoices: string;
      customers: string;
      avg_ticket: string | null;
      returning_customers: string;
    }>(
      `WITH inv AS (
         SELECT i.id, i.customer_id, i.grand_total,
                CASE WHEN c.loyalty_enrolled THEN 'members' ELSE 'non_members' END AS grp
           FROM ${APP}.pos_invoices i
           LEFT JOIN ${APP}.crm_customers c ON c.id = i.customer_id
          WHERE i.status = 'issued'
            AND i.business_date >= ?::date AND i.business_date <= ?::date
            AND (?::uuid IS NULL OR i.branch_id = ?::uuid)
       ), per_customer AS (
         SELECT grp, customer_id, COUNT(*) AS n FROM inv
          WHERE customer_id IS NOT NULL GROUP BY grp, customer_id
       )
       SELECT inv.grp, COUNT(*)::text AS invoices,
              COUNT(DISTINCT inv.customer_id)::text AS customers,
              AVG(inv.grand_total)::text AS avg_ticket,
              COALESCE((SELECT COUNT(*) FROM per_customer p
                         WHERE p.grp = inv.grp AND p.n >= 2), 0)::text AS returning_customers
         FROM inv GROUP BY inv.grp ORDER BY inv.grp`,
      [period.from, period.to, branch, branch],
    );

    return {
      report: 'members_vs_non_members',
      period,
      branch_id: branch,
      summary: {},
      columns: [
        'group',
        'invoices',
        'customers',
        'avg_ticket',
        'visits_per_customer',
        'return_rate_pct',
      ],
      rows: rows.map((row) => {
        const customers = Number(row.customers);

        return {
          group: row.grp,
          invoices: Number(row.invoices),
          customers,
          avg_ticket: new Decimal(row.avg_ticket ?? 0).toFixed(3),
          visits_per_customer:
            customers > 0
              ? new Decimal(row.invoices).div(customers).toFixed(2)
              : '0.00',
          return_rate_pct:
            customers > 0
              ? new Decimal(row.returning_customers)
                  .div(customers)
                  .mul(100)
                  .toFixed(1)
              : '0.0',
        };
      }),
    };
  }

  async tierDistribution(): Promise<ReportResult> {
    const rows = await this.rows<{
      tier_code: string;
      name: string;
      customers: string;
      enrolled: string;
      points: string;
    }>(
      `SELECT t.tier_code, t.name,
              COUNT(vs.customer_id)::text AS customers,
              COUNT(vs.customer_id) FILTER (WHERE c.loyalty_enrolled)::text AS enrolled,
              COALESCE(SUM(b.balance) FILTER (WHERE b.balance > 0), 0)::text AS points
         FROM ${APP}.crm_vip_tiers t
         LEFT JOIN ${APP}.crm_customer_vip_status vs ON vs.tier_id = t.id
         LEFT JOIN ${APP}.crm_customers c ON c.id = vs.customer_id
         LEFT JOIN ${APP}.loy_balances b ON b.customer_id = vs.customer_id
        GROUP BY t.id, t.tier_code, t.name, t.priority
        ORDER BY t.priority ASC`,
      [],
    );

    return {
      report: 'tier_distribution',
      period: await this.period({}),
      branch_id: null,
      summary: {},
      columns: ['tier_code', 'name', 'customers', 'enrolled', 'points'],
      rows: rows.map((row) => ({
        tier_code: row.tier_code,
        name: row.name,
        customers: Number(row.customers),
        enrolled: Number(row.enrolled),
        points: Number(row.points),
      })),
    };
  }

  async absentees(query: ReportQueryDto): Promise<ReportResult> {
    const rows = await this.rows<{
      customer_id: string;
      name: string;
      phone: string;
      segment_code: string;
      last_order_at: Date | null;
      lifetime_spend: string;
      balance: number | null;
    }>(
      `SELECT c.id AS customer_id, c.name, c.phone, c.segment_code, c.last_order_at,
              c.lifetime_spend::text, b.balance
         FROM ${APP}.crm_customers c
         LEFT JOIN ${APP}.loy_balances b ON b.customer_id = c.id
        WHERE c.segment_code IN ('at_risk', 'churned') AND c.loyalty_enrolled
          AND c.anonymized_at IS NULL AND c.merged_into IS NULL
        ORDER BY c.lifetime_spend DESC
        LIMIT ?`,
      [query.limit ?? 1000],
    );
    return {
      report: 'absentees',
      period: await this.period({}),
      branch_id: null,
      summary: { customers: rows.length },
      columns: [
        'customer_id',
        'name',
        'phone',
        'segment_code',
        'last_order_at',
        'lifetime_spend',
        'balance',
      ],
      rows: rows.map((row) => ({
        ...row,
        lifetime_spend: new Decimal(row.lifetime_spend).toFixed(3),
        balance: row.balance ?? 0,
      })),
    };
  }
}
