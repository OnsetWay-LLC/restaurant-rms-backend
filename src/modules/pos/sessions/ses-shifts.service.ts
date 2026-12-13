import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import {
  applyBranchScope,
  assertBranchInScope,
} from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { RestaurantService } from '../../organization/restaurant/restaurant.service';

import type { ListShiftsQueryDto, OpenShiftDto } from './dto/ses.dto';
import { audit, expectedAmount, isUniqueViolation } from './ses-common';
import type { CashSessionRow, ShiftRow, VarianceRow } from './ses-common';
import { assertPeriodOpen } from './ses-period-guard';
import { renderZReportHtml } from './z-report-html';
import type { ZReportPayload } from './z-report-html';

const APP = 'app';

interface TerminalLite {
  id: string;
  branch_id: string;
  terminal_code: string;
  name: string;
  status: string;
}

interface SessionReportRow extends CashSessionRow {
  cash_in_total: string;
  cash_out_total: string;
  pending_out_count: string;
}

/* FR-SES-001, 007, 008, 009 — work periods and the X / Z reports. */
@Injectable()
export class SesShiftsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly restaurant: RestaurantService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ open ----------------------------- */

  async open(
    dto: OpenShiftDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
    ip: string | null,
  ): Promise<ShiftRow & { warnings: string[] }> {
    const terminal = await this.db()('pos_terminals')
      .withSchema(APP)
      .where({ id: dto.terminal_id })
      .select<TerminalLite[]>(
        'id',
        'branch_id',
        'terminal_code',
        'name',
        'status',
      )
      .first();

    if (!terminal || terminal.status !== 'active') {
      throw new UnprocessableEntityException({
        code: 'SES_TERMINAL_INVALID',
        message: 'The terminal is not registered or was revoked.',
      });
    }

    assertBranchInScope(scope, terminal.branch_id);

    if (dto.client_generated_id) {
      const existing = await this.db()('ses_shifts')
        .withSchema(APP)
        .where({
          terminal_id: terminal.id,
          client_generated_id: dto.client_generated_id,
        })
        .select<ShiftRow[]>('*')
        .first();

      if (existing) return { ...existing, warnings: [] };
    }

    const profile = await this.restaurant.getProfile();
    const dateResult = await this.db().raw<{ rows: { d: string }[] }>(
      `SELECT (now() AT TIME ZONE ?)::date::text AS d`,
      [profile.timezone],
    );
    const businessDate = dateResult.rows[0].d;

    try {
      const opened = await this.db().transaction(async (trx) => {
        /* same lock as the day close: no shift slips into a closing day */
        await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [
          `ses_day:${terminal.branch_id}:${businessDate}`,
        ]);

        const closedDay = await trx('ses_business_days')
          .withSchema(APP)
          .where({ branch_id: terminal.branch_id, business_date: businessDate })
          .select<{ id: string }[]>('id')
          .first();

        if (closedDay) {
          throw new ConflictException({
            code: 'SES_BUSINESS_DAY_CLOSED',
            message: 'The business day is already closed.',
          });
        }

        /* FR-SES-012: no new work period inside a closed operating period */
        await assertPeriodOpen(this.db(), trx, {
          branchId: terminal.branch_id,
          businessDate,
          actorUserId: user.claims.sub,
          attempt: {
            entity: 'shift',
            clientGeneratedId: dto.client_generated_id ?? null,
            payload: { terminal_id: terminal.id },
          },
        });

        const [row] = await trx('ses_shifts')
          .withSchema(APP)
          .insert({
            branch_id: terminal.branch_id,
            terminal_id: terminal.id,
            business_date: businessDate,
            opened_by: user.claims.sub,
            client_generated_id: dto.client_generated_id ?? null,
          })
          .returning<ShiftRow[]>('*');

        await audit(trx, {
          branchId: terminal.branch_id,
          entityType: 'shift',
          entityId: row.id,
          eventType: 'ses.shift.opened',
          details: { terminal_id: terminal.id, business_date: businessDate },
          actorUserId: user.claims.sub,
          ipAddress: ip,
        });

        return row;
      });

      return {
        ...opened,
        warnings: await this.attendanceWarnings(user.claims.sub, businessDate),
      };
    } catch (error) {
      if (isUniqueViolation(error)) {
        const open = await this.db()('ses_shifts')
          .withSchema(APP)
          .where({ terminal_id: terminal.id, status: 'open' })
          .select<ShiftRow[]>('*')
          .first();

        throw new ConflictException({
          code: 'SES_SHIFT_ALREADY_OPEN',
          message: 'This terminal already has an open work period.',
          shift: open ?? null,
        });
      }

      throw error;
    }
  }

  /*
   * B17: opening a work period without a check-in today is allowed but
   * flagged. Attendance is only read (att_check_ins through sec_users).
   */
  private async attendanceWarnings(
    userId: string,
    businessDate: string,
  ): Promise<string[]> {
    try {
      const found = await this.db().raw<{ rows: { id: string }[] }>(
        `SELECT c.id
           FROM ${APP}.att_check_ins c
           JOIN ${APP}.sec_users u ON u.employee_id = c.employee_id
          WHERE u.id = ? AND c.work_date = ?::date
            AND c.direction = 'check_in' AND c.voided_at IS NULL
          LIMIT 1`,
        [userId, businessDate],
      );

      return found.rows.length > 0 ? [] : ['ATT_NO_CHECK_IN'];
    } catch {
      /* attendance tables unavailable: never block the till */
      return [];
    }
  }

  /* ----------------------------- read ------------------------------ */

  async list(query: ListShiftsQueryDto, scope: DataScope) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;

    const build = () => {
      const q = this.db()('ses_shifts as s')
        .withSchema(APP)
        .join('pos_terminals as t', 't.id', 's.terminal_id');

      if (query.branch_id) q.where('s.branch_id', query.branch_id);
      if (query.status) q.where('s.status', query.status);
      if (query.business_date) q.where('s.business_date', query.business_date);
      applyBranchScope(q, 's.branch_id', scope);

      return q;
    };

    const [items, count] = await Promise.all([
      build()
        .select('s.*', 't.terminal_code', 't.name as terminal_name')
        .orderBy([{ column: 's.opened_at', order: 'desc' }])
        .limit(limit)
        .offset((page - 1) * limit),
      build().count<{ count: string }[]>({ count: '*' }).first(),
    ]);

    return { items, total: Number(count?.count ?? 0), page, limit };
  }

  async get(id: string, scope: DataScope) {
    const shift = await this.requireShift(id);
    assertBranchInScope(scope, shift.branch_id);

    const sessions = await this.db()('ses_cash_sessions')
      .withSchema(APP)
      .where({ shift_id: id })
      .select<CashSessionRow[]>('*')
      .orderBy('opened_at', 'asc');

    /* F1: the same count the close check uses, so the screen need not page through the order list */
    const open = await this.db()('pos_orders as o')
      .withSchema(APP)
      .where('o.shift_id', id)
      .where((qb) => {
        qb.whereIn('o.status', [
          'confirmed',
          'in_kitchen',
          'ready',
          'served',
          'parked',
        ]).orWhere((draft) => {
          draft.where('o.status', 'draft').whereRaw(
            `EXISTS (SELECT 1 FROM ${APP}.pos_order_lines l
                        WHERE l.order_id = o.id AND l.status = 'active')`,
          );
        });
      })
      .count<{ n: string }[]>({ n: '*' })
      .first();

    return {
      ...shift,
      cash_sessions: sessions,
      open_orders_count: Number(open?.n ?? 0),
    };
  }

  async requireShift(id: string): Promise<ShiftRow> {
    const row = await this.db()('ses_shifts')
      .withSchema(APP)
      .where({ id })
      .select<ShiftRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'SES_SHIFT_NOT_FOUND',
        message: 'Work period was not found.',
      });
    }

    return row;
  }

  /* ------------------------------ close ---------------------------- */

  async close(id: string, user: AuthenticatedUserContext, scope: DataScope) {
    const existing = await this.requireShift(id);
    assertBranchInScope(scope, existing.branch_id);

    return this.db().transaction(async (trx) => {
      const shift = await trx('ses_shifts')
        .withSchema(APP)
        .where({ id })
        .forUpdate()
        .select<ShiftRow[]>('*')
        .first();

      if (!shift) {
        throw new NotFoundException({
          code: 'SES_SHIFT_NOT_FOUND',
          message: 'Work period was not found.',
        });
      }

      if (shift.status === 'closed') {
        throw new ConflictException({
          code: 'SES_SHIFT_ALREADY_CLOSED',
          message: 'The work period is already closed.',
        });
      }

      await assertPeriodOpen(this.db(), trx, {
        branchId: shift.branch_id,
        businessDate: shift.business_date,
        actorUserId: user.claims.sub,
        attempt: { entity: 'shift_close' },
      });

      const sessions = await trx('ses_cash_sessions')
        .withSchema(APP)
        .where({ shift_id: id })
        .select<CashSessionRow[]>('*');

      const open = sessions.find((s) => s.status === 'open');

      if (open) {
        throw new ConflictException({
          code: 'SES_SESSION_STILL_OPEN',
          message: 'Close the cash session first (count the drawer).',
          cash_session_id: open.id,
        });
      }

      const flagged = sessions.filter((s) => s.status === 'variance_flagged');

      if (flagged.length > 0) {
        throw new ConflictException({
          code: 'SES_VARIANCE_UNRESOLVED',
          message: 'A cash variance must be approved before closing.',
          cash_session_ids: flagged.map((s) => s.id),
        });
      }

      /*
       * F1: a shift cannot close while it still has live orders (an
       * empty draft does not count). The cashier must pay, void or
       * finish them first.
       */
      const openOrders = await trx('pos_orders as o')
        .withSchema(APP)
        .where('o.shift_id', id)
        .where((qb) => {
          qb.whereIn('o.status', [
            'confirmed',
            'in_kitchen',
            'ready',
            'served',
            'parked',
          ]).orWhere((draft) => {
            draft.where('o.status', 'draft').whereRaw(
              `EXISTS (SELECT 1 FROM ${APP}.pos_order_lines l
                          WHERE l.order_id = o.id AND l.status = 'active')`,
            );
          });
        })
        .select<{ id: string }[]>('o.id');

      if (openOrders.length > 0) {
        throw new ConflictException({
          code: 'POS_SHIFT_HAS_OPEN_ORDERS',
          message:
            'The work period still has open orders. Pay, void or finish them before closing.',
          open_orders: openOrders.length,
          order_ids: openOrders.map((o) => o.id),
        });
      }

      /* the official Z number: one counter row per branch, locked */
      await trx.raw(
        `INSERT INTO ${APP}.ses_branch_counters (branch_id, last_z_no)
         VALUES (?, 0) ON CONFLICT (branch_id) DO NOTHING`,
        [shift.branch_id],
      );
      const counter = await trx.raw<{ rows: { last_z_no: number }[] }>(
        `UPDATE ${APP}.ses_branch_counters
            SET last_z_no = last_z_no + 1
          WHERE branch_id = ?
        RETURNING last_z_no`,
        [shift.branch_id],
      );
      const sequenceNo = counter.rows[0].last_z_no;

      await trx('ses_shifts').withSchema(APP).where({ id }).update({
        status: 'closed',
        closed_by: user.claims.sub,
        closed_at: trx.fn.now(),
        updated_at: trx.fn.now(),
      });

      const closed = await trx('ses_shifts')
        .withSchema(APP)
        .where({ id })
        .select<ShiftRow[]>('*')
        .first();

      const payload = await this.buildPayload(trx, closed ?? shift, 'z');

      const [snapshot] = await trx('ses_report_snapshots')
        .withSchema(APP)
        .insert({
          branch_id: shift.branch_id,
          shift_id: id,
          report_type: 'z',
          sequence_no: sequenceNo,
          payload: JSON.stringify(payload),
          generated_by: user.claims.sub,
        })
        .returning<{ id: string; sequence_no: number; generated_at: Date }[]>([
          'id',
          'sequence_no',
          'generated_at',
        ]);

      await audit(trx, {
        branchId: shift.branch_id,
        entityType: 'shift',
        entityId: id,
        eventType: 'ses.shift.closed',
        details: {
          z_sequence_no: sequenceNo,
          opened_by: shift.opened_by,
          closed_by: user.claims.sub,
        },
        actorUserId: user.claims.sub,
      });

      return {
        shift: closed ?? shift,
        z_report: {
          id: snapshot.id,
          sequence_no: snapshot.sequence_no,
          generated_at: snapshot.generated_at,
          payload,
        },
      };
    });
  }

  /* ----------------------------- reports --------------------------- */

  async xReport(id: string, scope: DataScope) {
    const shift = await this.requireShift(id);
    assertBranchInScope(scope, shift.branch_id);

    if (shift.status === 'closed') {
      throw new ConflictException({
        code: 'SES_SHIFT_ALREADY_CLOSED',
        message: 'The work period is closed; use the Z report.',
        report_path: `/api/v1/work-periods/${id}/reports/z`,
      });
    }

    return {
      report_type: 'x',
      title: 'تقرير X — غير رسمي',
      generated_at: new Date().toISOString(),
      ...(await this.buildPayload(this.db(), shift, 'x')),
    };
  }

  async zReport(id: string, scope: DataScope) {
    const shift = await this.requireShift(id);
    assertBranchInScope(scope, shift.branch_id);

    const snapshot = await this.db()('ses_report_snapshots')
      .withSchema(APP)
      .where({ shift_id: id, report_type: 'z' })
      .select<
        {
          id: string;
          sequence_no: number;
          payload: unknown;
          generated_by: string;
          generated_at: Date;
        }[]
      >('id', 'sequence_no', 'payload', 'generated_by', 'generated_at')
      .first();

    if (!snapshot) {
      throw new NotFoundException({
        code: 'SES_REPORT_NOT_FOUND',
        message: 'The Z report exists only after the work period is closed.',
      });
    }

    return {
      report_type: 'z',
      title: 'تقرير Z — رسمي',
      ...snapshot,
    };
  }

  /* B15: printable Z report (HTML, RTL) from the frozen snapshot */
  async zReportHtml(id: string, scope: DataScope): Promise<string> {
    const report = await this.zReport(id, scope);

    return renderZReportHtml(report.payload as ZReportPayload, {
      sequence_no: report.sequence_no,
      generated_at: report.generated_at,
    });
  }

  /*
   * The report body: cash sessions with movements and variances. Sales by
   * payment method, discounts, voids and tax are empty until the POS
   * orders and payments exist (they plug in here).
   */
  private async buildPayload(
    db: Knex | Knex.Transaction,
    shift: ShiftRow,
    kind: 'x' | 'z',
  ) {
    const terminal = await db('pos_terminals')
      .withSchema(APP)
      .where({ id: shift.terminal_id })
      .select<{ terminal_code: string; name: string }[]>(
        'terminal_code',
        'name',
      )
      .first();

    const sessionsResult = await db.raw<{ rows: SessionReportRow[] }>(
      `SELECT s.*,
              COALESCE(SUM(m.amount) FILTER (WHERE m.movement_type = 'cash_in' AND m.status = 'applied' AND m.voided_at IS NULL), 0)::text AS cash_in_total,
              COALESCE(SUM(m.amount) FILTER (WHERE m.movement_type = 'cash_out' AND m.status = 'applied' AND m.voided_at IS NULL), 0)::text AS cash_out_total,
              COUNT(m.id) FILTER (WHERE m.status = 'pending_approval')::text AS pending_out_count
         FROM ${APP}.ses_cash_sessions s
         LEFT JOIN ${APP}.ses_cash_movements m ON m.cash_session_id = s.id
        WHERE s.shift_id = ?
        GROUP BY s.id
        ORDER BY s.opened_at`,
      [shift.id],
    );

    const sessions = [];

    for (const session of sessionsResult.rows) {
      const variance = await db('ses_variances')
        .withSchema(APP)
        .where({ cash_session_id: session.id })
        .select<VarianceRow[]>('*')
        .first();

      sessions.push({
        cash_session_id: session.id,
        cashier_user_id: session.cashier_user_id,
        status: session.status,
        opening_float: session.opening_float,
        cash_in_total: session.cash_in_total,
        cash_out_total: session.cash_out_total,
        pending_cash_out_count: Number(session.pending_out_count),
        expected_amount: await expectedAmount(db, session.id),
        counted_amount: variance?.counted_amount ?? null,
        variance_amount: variance?.variance_amount ?? null,
        variance_status: variance?.variance_status ?? null,
        resolution_note: variance?.resolution_note ?? null,
      });
    }

    const byMethod = await db.raw<{
      rows: { method: string; count: string; amount: string; tips: string }[];
    }>(
      `SELECT method, COUNT(*)::text AS count,
              SUM(amount)::text AS amount, SUM(tip_amount)::text AS tips
         FROM ${APP}.pos_payments
        WHERE shift_id = ? AND status = 'completed'
        GROUP BY method
        ORDER BY method`,
      [shift.id],
    );
    const totals = await db.raw<{
      rows: {
        orders_count: string;
        discounts_total: string;
        tax_total: string;
        net_sales: string;
      }[];
    }>(
      `SELECT COUNT(*)::text AS orders_count,
              COALESCE(SUM(i.discount_total), 0)::text AS discounts_total,
              COALESCE(SUM(i.sales_tax), 0)::text AS tax_total,
              COALESCE(SUM(i.grand_total), 0)::text AS net_sales
         FROM ${APP}.pos_invoices i
        WHERE i.order_id IN (
              SELECT order_id FROM ${APP}.pos_payments
               WHERE shift_id = ? AND status = 'completed')`,
      [shift.id],
    );
    const voids = await db.raw<{ rows: { voids_total: string }[] }>(
      `SELECT COALESCE(SUM(l.quantity * (l.unit_price + l.modifiers_total)), 0)::numeric(18,4)::text AS voids_total
         FROM ${APP}.pos_order_lines l
         JOIN ${APP}.pos_orders o ON o.id = l.order_id
        WHERE o.shift_id = ? AND l.status = 'voided'`,
      [shift.id],
    );
    const refunds = await db.raw<{
      rows: { method: string; count: string; amount: string }[];
    }>(
      `SELECT method, COUNT(*)::text AS count, SUM(amount)::numeric(18,4)::text AS amount
         FROM ${APP}.pos_refunds
        WHERE shift_id = ? AND status = 'completed'
        GROUP BY method
        ORDER BY method`,
      [shift.id],
    );
    const flow = await db.raw<{
      rows: {
        opened: string;
        collected: string;
        carried_count: string;
        carried_total: string;
        previous: string;
      }[];
    }>(
      `SELECT
         (SELECT COUNT(*) FROM ${APP}.pos_orders WHERE shift_id = ?)::text AS opened,
         (SELECT COALESCE(SUM(amount), 0) FROM ${APP}.pos_payments
           WHERE shift_id = ? AND status = 'completed')::numeric(18,4)::text AS collected,
         (SELECT COUNT(*) FROM ${APP}.pos_orders
           WHERE shift_id = ? AND status IN ('draft','confirmed','in_kitchen','ready','served','parked'))::text AS carried_count,
         (SELECT COALESCE(SUM(COALESCE(payable_total, 0)), 0) FROM ${APP}.pos_orders
           WHERE shift_id = ? AND status IN ('draft','confirmed','in_kitchen','ready','served','parked'))::numeric(18,4)::text AS carried_total,
         (SELECT COALESCE(SUM(p.amount), 0) FROM ${APP}.pos_payments p
           JOIN ${APP}.pos_orders o ON o.id = p.order_id
          WHERE p.shift_id = ? AND p.status = 'completed' AND o.shift_id <> p.shift_id)::numeric(18,4)::text AS previous`,
      [shift.id, shift.id, shift.id, shift.id, shift.id],
    );
    const f = flow.rows[0];
    const t = totals.rows[0];

    return {
      kind,
      shift_id: shift.id,
      branch_id: shift.branch_id,
      terminal: terminal ?? null,
      business_date: shift.business_date,
      opened_by: shift.opened_by,
      opened_at: shift.opened_at,
      closed_by: shift.closed_by,
      closed_at: shift.closed_at,
      cash_sessions: sessions,
      sales: {
        orders_count: Number(t?.orders_count ?? 0),
        by_payment_method: byMethod.rows,
        refunds_by_method: refunds.rows,
        grand_total: t?.net_sales ?? '0.0000',
        discounts_total: t?.discounts_total ?? '0.0000',
        voids_total: voids.rows[0]?.voids_total ?? '0.0000',
        tax_total: t?.tax_total ?? '0.0000',
        /* A5: what this shift opened, collected and left behind */
        orders_opened_this_shift: Number(f?.opened ?? 0),
        collected_this_shift: f?.collected ?? '0.0000',
        carried_over_orders: {
          count: Number(f?.carried_count ?? 0),
          total: f?.carried_total ?? '0.0000',
        },
        collected_from_previous_shifts: f?.previous ?? '0.0000',
      },
    };
  }
}
