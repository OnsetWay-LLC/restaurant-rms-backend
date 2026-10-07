import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { applyBranchScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';

import type {
  AbsenceRecord,
  AbsenceRecordView,
  DisciplinaryAction,
  DisciplinaryActionView,
  LatenessTier,
  MonthlySheet,
  MonthlySheetView,
  PendingItems,
  SheetTotals,
} from './discipline.types';

const S = 'app';

type Db = Knex | Knex.Transaction;

async function first<T>(query: Knex.QueryBuilder): Promise<T | undefined> {
  const row: unknown = await query.first();

  return row as T | undefined;
}

async function many<T>(query: Knex.QueryBuilder): Promise<T[]> {
  const rows: unknown = await query;

  return rows as T[];
}

async function countOf(query: Knex.QueryBuilder): Promise<number> {
  const rows: unknown = await query.count('* as count');

  return Number((rows as { count: string }[])[0]?.count ?? 0);
}

@Injectable()
export class DisciplineRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  get knex(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ absences ------------------------ */

  /*
   * Days with a shift and no valid punch, before "before".
   */
  listAbsenceCandidates(
    branchId: string,
    from: string,
    to: string,
  ): Promise<
    { employee_id: string; work_date: string; shift_assignment_id: string }[]
  > {
    return many(
      this.knex
        .from(`${S}.att_shift_assignments as a`)
        .join(`${S}.hr_employees as e`, 'e.id', 'a.employee_id')
        .distinctOn(['a.employee_id', 'a.work_date'])
        .select('a.employee_id', 'a.work_date', 'a.id as shift_assignment_id')
        .where('a.branch_id', branchId)
        .where('a.work_date', '>=', from)
        .where('a.work_date', '<=', to)
        .whereNot('e.employment_status', 'terminated')
        .whereNotExists(function () {
          void this.select('c.id')
            .from(`${S}.att_check_ins as c`)
            .whereRaw('c.employee_id = a.employee_id')
            .whereRaw('c.work_date = a.work_date')
            .whereNull('c.voided_at');
        })
        .orderBy(['a.employee_id', 'a.work_date', 'a.planned_start_at']),
    );
  }

  hasPendingCorrection(employeeId: string, workDate: string): Promise<boolean> {
    return first(
      this.knex.from(`${S}.att_correction_requests`).select('id').where({
        employee_id: employeeId,
        work_date: workDate,
        status: 'pending_approval',
      }),
    ).then((row) => row !== undefined);
  }

  findActiveAbsence(
    db: Db,
    employeeId: string,
    workDate: string,
  ): Promise<AbsenceRecord | undefined> {
    return first(
      db
        .from(`${S}.att_absence_records`)
        .select('*')
        .where({ employee_id: employeeId, work_date: workDate })
        .whereNull('voided_at'),
    );
  }

  findAbsence(db: Db, id: string): Promise<AbsenceRecord | undefined> {
    const query = db.from(`${S}.att_absence_records`).select('*').where({ id });

    if (db !== this.knex) void query.forUpdate();

    return first(query);
  }

  findAbsenceView(id: string): Promise<AbsenceRecordView | undefined> {
    return first(this.absenceViewQuery().where('a.id', id));
  }

  /*
   * Active absences of the range (to re-check them).
   */
  listActiveAbsences(
    branchId: string,
    from: string,
    to: string,
  ): Promise<AbsenceRecord[]> {
    return many(
      this.knex
        .from(`${S}.att_absence_records`)
        .select('*')
        .where({ branch_id: branchId })
        .whereNull('voided_at')
        .where('work_date', '>=', from)
        .where('work_date', '<=', to),
    );
  }

  async insertAbsence(db: Db, data: Record<string, unknown>): Promise<string> {
    const [row] = await db('att_absence_records')
      .withSchema(S)
      .insert(data)
      .returning<{ id: string }[]>('id');

    return row?.id ?? '';
  }

  async updateAbsence(
    db: Db,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await db('att_absence_records').withSchema(S).where({ id }).update(data);
  }

  /*
   * Unauthorized absences in a row, ending on the date.
   */
  async consecutiveAbsences(employeeId: string, date: string): Promise<number> {
    const rows = await many<{ work_date: string }>(
      this.knex
        .from(`${S}.att_absence_records`)
        .select('work_date')
        .where({ employee_id: employeeId })
        .whereNull('voided_at')
        .where('work_date', '<=', date)
        .orderBy('work_date', 'desc')
        .limit(31),
    );

    let count = 0;
    let expected = date;

    for (const row of rows) {
      if (row.work_date !== expected) break;
      count += 1;
      const d = new Date(`${expected}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() - 1);
      expected = d.toISOString().slice(0, 10);
    }

    return count;
  }

  async listAbsences(
    filters: {
      branch_id?: string;
      employee_id?: string;
      date_from?: string;
      date_to?: string;
      include_voided: boolean;
      limit: number;
      offset: number;
    },
    scope: DataScope,
  ): Promise<{ items: AbsenceRecordView[]; total: number }> {
    const build = () => {
      const query = this.absenceViewQuery();

      if (filters.branch_id) void query.where('a.branch_id', filters.branch_id);
      if (filters.employee_id)
        void query.where('a.employee_id', filters.employee_id);
      if (filters.date_from)
        void query.where('a.work_date', '>=', filters.date_from);
      if (filters.date_to)
        void query.where('a.work_date', '<=', filters.date_to);
      if (!filters.include_voided) void query.whereNull('a.voided_at');
      applyBranchScope(query, 'a.branch_id', scope);

      return query;
    };

    const [items, total] = await Promise.all([
      many<AbsenceRecordView>(
        build()
          .orderBy('a.work_date', 'desc')
          .limit(filters.limit)
          .offset(filters.offset),
      ),
      countOf(build().clearSelect()),
    ]);

    return { items, total };
  }

  /* ------------------------------ lateness ------------------------ */

  listTiers(activeOnly = false): Promise<LatenessTier[]> {
    const query = this.knex.from(`${S}.att_lateness_policy_tiers`).select('*');

    if (activeOnly) void query.where({ is_active: true });

    return many(query.orderBy('tier_level', 'asc'));
  }

  async replaceTiers(rows: Record<string, unknown>[]): Promise<void> {
    await this.knex.transaction(async (trx) => {
      await trx('att_lateness_policy_tiers').withSchema(S).delete();

      if (rows.length > 0) {
        await trx('att_lateness_policy_tiers').withSchema(S).insert(rows);
      }
    });
  }

  /*
   * Late days per employee of the branch in the month.
   */
  countLateDays(
    branchId: string,
    monthStart: string,
  ): Promise<{ employee_id: string; late_days: string }[]> {
    return many(
      this.knex
        .from(`${S}.att_daily_summaries`)
        .select('employee_id')
        .count('* as late_days')
        .where({ branch_id: branchId })
        .where('late_minutes', '>', 0)
        .where('work_date', '>=', monthStart)
        .whereRaw("work_date < (?::date + interval '1 month')", [monthStart])
        .groupBy('employee_id'),
    );
  }

  listLatenessActions(
    branchId: string,
    monthStart: string,
  ): Promise<DisciplinaryAction[]> {
    return many(
      this.knex
        .from(`${S}.hr_disciplinary_actions`)
        .select('*')
        .where({
          branch_id: branchId,
          source: 'lateness_policy',
        })
        .whereRaw('coalesce(original_period_month, period_month) = ?', [
          monthStart,
        ])
        .whereNot('status', 'cancelled'),
    );
  }

  /* ------------------------------ disciplinary -------------------- */

  /*
   * First month from monthStart whose payroll is not approved / waiting
   * approval (penalties and incentives move forward).
   */
  async openPayrollMonth(db: Db, monthStart: string): Promise<string> {
    const rows = await many<{ period_month: string }>(
      db
        .from(`${S}.hr_payroll_runs`)
        .select('period_month')
        .where('period_month', '>=', monthStart)
        .whereIn('status', ['pending_approval', 'posted']),
    );
    const closed = new Set(rows.map((row) => row.period_month));
    let month = monthStart;

    while (closed.has(month)) {
      const d = new Date(`${month}T00:00:00Z`);
      d.setUTCMonth(d.getUTCMonth() + 1);
      month = d.toISOString().slice(0, 10);
    }

    return month;
  }

  async insertAction(db: Db, data: Record<string, unknown>): Promise<string> {
    const [row] = await db('hr_disciplinary_actions')
      .withSchema(S)
      .insert(data)
      .returning<{ id: string }[]>('id');

    return row?.id ?? '';
  }

  findAction(db: Db, id: string): Promise<DisciplinaryAction | undefined> {
    const query = db
      .from(`${S}.hr_disciplinary_actions`)
      .select('*')
      .where({ id });

    if (db !== this.knex) void query.forUpdate();

    return first(query);
  }

  findActionView(id: string): Promise<DisciplinaryActionView | undefined> {
    return first(this.actionViewQuery().where('d.id', id));
  }

  async updateAction(
    db: Db,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await db('hr_disciplinary_actions')
      .withSchema(S)
      .where({ id })
      .update({ ...data, updated_at: this.knex.fn.now() });
  }

  async listActions(
    filters: {
      branch_id?: string;
      employee_id?: string;
      status?: string;
      action_type?: string;
      period_month?: string;
      limit: number;
      offset: number;
    },
    scope: DataScope | null,
  ): Promise<{ items: DisciplinaryActionView[]; total: number }> {
    const build = () => {
      const query = this.actionViewQuery();

      if (filters.branch_id) void query.where('d.branch_id', filters.branch_id);
      if (filters.employee_id)
        void query.where('d.employee_id', filters.employee_id);
      if (filters.status) void query.where('d.status', filters.status);
      if (filters.action_type)
        void query.where('d.action_type', filters.action_type);
      if (filters.period_month)
        void query.where('d.period_month', filters.period_month);
      if (scope) applyBranchScope(query, 'd.branch_id', scope);

      return query;
    };

    const [items, total] = await Promise.all([
      many<DisciplinaryActionView>(
        build()
          .orderBy('d.created_at', 'desc')
          .limit(filters.limit)
          .offset(filters.offset),
      ),
      countOf(build().clearSelect()),
    ]);

    return { items, total };
  }

  /* ------------------------------ monthly sheets ------------------ */

  listSheetEmployees(
    branchId: string,
    monthStart: string,
  ): Promise<{ id: string }[]> {
    return many(
      this.knex
        .from(`${S}.hr_employees`)
        .select('id')
        .where({ branch_id: branchId })
        .where(
          'hire_date',
          '<',
          this.knex.raw("(?::date + interval '1 month')", [monthStart]),
        )
        .where((builder) => {
          void builder
            .whereNot('employment_status', 'terminated')
            .orWhere('termination_date', '>=', monthStart);
        }),
    );
  }

  /*
   * FR-ATT-026 — totals from the daily summaries, absences, approved
   * overtime and approved leaves of the month.
   */
  async computeTotals(
    employeeId: string,
    monthStart: string,
  ): Promise<SheetTotals> {
    const result = await this.knex.raw<{ rows: SheetTotals[] }>(
      `WITH m AS (
         SELECT ?::date AS s, (?::date + interval '1 month' - interval '1 day')::date AS e
       ),
       sm AS (
         SELECT
           count(*) FILTER (WHERE shift_assignment_id IS NOT NULL)::int AS scheduled_days,
           count(*) FILTER (WHERE first_check_in_at IS NOT NULL)::int AS worked_days,
           coalesce(sum(net_minutes), 0)::int AS net_minutes,
           count(*) FILTER (WHERE late_minutes > 0)::int AS late_days,
           coalesce(sum(late_minutes), 0)::int AS late_minutes,
           coalesce(sum(early_leave_minutes), 0)::int AS early_leave_minutes,
           coalesce(sum(short_leave_minutes), 0)::int AS short_leave_minutes,
           count(*) FILTER (WHERE flags && ARRAY['missing_check_out', 'unpaired_punch']::text[])::int AS incomplete_days
         FROM ${S}.att_daily_summaries, m
         WHERE employee_id = ? AND work_date BETWEEN m.s AND m.e
       ),
       ab AS (
         SELECT count(*)::int AS absence_days
         FROM ${S}.att_absence_records, m
         WHERE employee_id = ? AND voided_at IS NULL AND work_date BETWEEN m.s AND m.e
       ),
       ot AS (
         SELECT coalesce(sum(overtime_minutes), 0)::int AS approved_overtime_minutes,
                coalesce(sum(overtime_minutes * multiplier), 0)::numeric(10,2)::text AS approved_overtime_weighted_minutes
         FROM ${S}.att_overtime_records, m
         WHERE employee_id = ? AND status = 'approved' AND work_date BETWEEN m.s AND m.e
       ),
       off AS (
         SELECT coalesce(bs.weekly_off_days, '{5}'::smallint[]) AS days
         FROM ${S}.hr_employees e
         LEFT JOIN ${S}.att_branch_settings bs ON bs.branch_id = e.branch_id
         WHERE e.id = ?
       ),
       lv AS (
         SELECT
           coalesce(sum(CASE WHEN t.is_paid THEN d.n ELSE 0 END), 0)::numeric(6,2)::text AS paid_leave_days,
           coalesce(sum(CASE WHEN NOT t.is_paid THEN d.n ELSE 0 END), 0)::numeric(6,2)::text AS unpaid_leave_days
         FROM ${S}.att_leave_requests r
         JOIN ${S}.att_leave_types t ON t.id = r.leave_type_id
         CROSS JOIN m
         CROSS JOIN off
         CROSS JOIN LATERAL (
           SELECT count(*) AS n
           FROM generate_series(greatest(r.start_date, m.s), least(r.end_date, m.e), interval '1 day') g
           WHERE t.counts_weekly_off
              OR NOT (extract(dow FROM g)::smallint = ANY (off.days))
         ) d
         WHERE r.employee_id = ? AND r.status = 'approved'
           AND r.start_date <= m.e AND r.end_date >= m.s
       )
       SELECT sm.*, ab.*, ot.*, lv.* FROM sm, ab, ot, lv`,
      [
        monthStart,
        monthStart,
        employeeId,
        employeeId,
        employeeId,
        employeeId,
        employeeId,
      ],
    );

    return result.rows[0];
  }

  async pendingItems(
    employeeId: string,
    monthStart: string,
  ): Promise<PendingItems> {
    const result = await this.knex.raw<{ rows: PendingItems[] }>(
      `WITH m AS (
         SELECT ?::date AS s, (?::date + interval '1 month' - interval '1 day')::date AS e
       )
       SELECT
         (SELECT count(*)::int FROM ${S}.att_correction_requests, m
           WHERE employee_id = ? AND status = 'pending_approval' AND work_date BETWEEN m.s AND m.e) AS corrections,
         (SELECT count(*)::int FROM ${S}.att_overtime_records, m
           WHERE employee_id = ? AND status = 'pending_approval' AND work_date BETWEEN m.s AND m.e) AS overtime,
         (SELECT count(*)::int FROM ${S}.att_leave_requests, m
           WHERE employee_id = ? AND status IN ('pending_hr', 'pending_manager')
             AND start_date <= m.e AND end_date >= m.s) AS leaves,
         (SELECT count(*)::int FROM ${S}.att_short_leave_requests, m
           WHERE employee_id = ? AND status IN ('pending_hr', 'pending_manager')
             AND request_date BETWEEN m.s AND m.e) AS short_leaves`,
      [monthStart, monthStart, employeeId, employeeId, employeeId, employeeId],
    );

    return result.rows[0];
  }

  findSheet(db: Db, id: string): Promise<MonthlySheet | undefined> {
    const query = db.from(`${S}.att_monthly_sheets`).select('*').where({ id });

    if (db !== this.knex) void query.forUpdate();

    return first(query);
  }

  findSheetFor(
    employeeId: string,
    monthStart: string,
  ): Promise<MonthlySheet | undefined> {
    return first(
      this.knex
        .from(`${S}.att_monthly_sheets`)
        .select('*')
        .where({ employee_id: employeeId, period_month: monthStart }),
    );
  }

  findSheetView(id: string): Promise<MonthlySheetView | undefined> {
    return first(this.sheetViewQuery().where('s.id', id));
  }

  async upsertSheet(data: Record<string, unknown>): Promise<void> {
    await this.knex('att_monthly_sheets')
      .withSchema(S)
      .insert(data)
      .onConflict(['employee_id', 'period_month'])
      .merge();
  }

  async updateSheet(
    db: Db,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await db('att_monthly_sheets').withSchema(S).where({ id }).update(data);
  }

  listSheets(
    filters: {
      branch_id?: string;
      employee_id?: string;
      period_month: string;
      status?: string;
    },
    scope: DataScope,
  ): Promise<MonthlySheetView[]> {
    const query = this.sheetViewQuery().where(
      's.period_month',
      filters.period_month,
    );

    if (filters.branch_id) void query.where('s.branch_id', filters.branch_id);
    if (filters.employee_id)
      void query.where('s.employee_id', filters.employee_id);
    if (filters.status) void query.where('s.status', filters.status);
    applyBranchScope(query, 's.branch_id', scope);

    return many(query.orderBy('e.full_name', 'asc'));
  }

  /* ------------------------------ views --------------------------- */

  private absenceViewQuery(): Knex.QueryBuilder {
    return this.knex
      .from(`${S}.att_absence_records as a`)
      .join(`${S}.hr_employees as e`, 'e.id', 'a.employee_id')
      .select('a.*', 'e.employee_code', 'e.full_name as employee_full_name');
  }

  private actionViewQuery(): Knex.QueryBuilder {
    return this.knex
      .from(`${S}.hr_disciplinary_actions as d`)
      .join(`${S}.hr_employees as e`, 'e.id', 'd.employee_id')
      .select('d.*', 'e.employee_code', 'e.full_name as employee_full_name');
  }

  private sheetViewQuery(): Knex.QueryBuilder {
    return this.knex
      .from(`${S}.att_monthly_sheets as s`)
      .join(`${S}.hr_employees as e`, 'e.id', 's.employee_id')
      .select('s.*', 'e.employee_code', 'e.full_name as employee_full_name');
  }
}
