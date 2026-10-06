import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { applyBranchScope } from '../../auth/authorization/data-scope';
import type { DataScope } from '../../auth/authorization/data-scope';
import { DatabaseService } from '../../database/database.service';

import type {
  ApprovalStatus,
  AttBranchRow,
  AttEmployeeRow,
  BranchSettings,
  CheckIn,
  CorrectionRequest,
  CorrectionRequestView,
  DailySummary,
  DailySummaryView,
  OvertimeRecord,
  OvertimeRecordView,
  ShiftAssignment,
  ShiftAssignmentView,
  ShiftTemplate,
} from './attendance.types';

const S = 'app';

type Db = Knex | Knex.Transaction;

export interface RangeFilters {
  branch_id?: string;
  employee_id?: string;
  date_from: string;
  date_to: string;
}

export interface ApprovalFilters {
  branch_id?: string;
  employee_id?: string;
  status?: ApprovalStatus;
  date_from?: string;
  date_to?: string;
  limit: number;
  offset: number;
}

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
export class AttendanceRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  get knex(): Knex {
    return this.databaseService.getConnection();
  }

  /* ---------------------------------------------------------------- */
  /* Lookups                                                           */
  /* ---------------------------------------------------------------- */

  findBranch(id: string): Promise<AttBranchRow | undefined> {
    return first(
      this.knex
        .from(`${S}.branches`)
        .select('id', 'name', 'status', 'timezone_code')
        .where({ id }),
    );
  }

  findEmployee(
    id: string,
    db: Db = this.knex,
  ): Promise<AttEmployeeRow | undefined> {
    return first(
      db
        .from(`${S}.hr_employees`)
        .select(
          'id',
          'branch_id',
          'employee_code',
          'full_name',
          'employment_status',
          'termination_date',
        )
        .where({ id }),
    );
  }

  /*
   * Serializes punches / corrections of one employee.
   */
  async lockEmployee(trx: Knex.Transaction, id: string): Promise<void> {
    await trx.from(`${S}.hr_employees`).select('id').where({ id }).forUpdate();
  }

  async findEmployeeIdByUser(userId: string): Promise<string | null> {
    const row = await first<{ employee_id: string | null }>(
      this.knex
        .from(`${S}.sec_users`)
        .select('employee_id')
        .where({ id: userId }),
    );

    return row?.employee_id ?? null;
  }

  async localDate(at: Date | string, timezone: string): Promise<string> {
    const result = await this.knex.raw<{ rows: { d: string }[] }>(
      'SELECT (?::timestamptz AT TIME ZONE ?)::date::text AS d',
      [at, timezone],
    );

    return result.rows[0]?.d ?? '';
  }

  /* ---------------------------------------------------------------- */
  /* Settings                                                          */
  /* ---------------------------------------------------------------- */

  findSettings(branchId: string): Promise<BranchSettings | undefined> {
    return first(
      this.knex
        .from(`${S}.att_branch_settings`)
        .select('*')
        .where({ branch_id: branchId }),
    );
  }

  async upsertSettings(
    branchId: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await this.knex(`att_branch_settings`)
      .withSchema(S)
      .insert({ branch_id: branchId, ...data })
      .onConflict('branch_id')
      .merge({ ...data, updated_at: this.knex.fn.now() });
  }

  /* ---------------------------------------------------------------- */
  /* Shift templates                                                   */
  /* ---------------------------------------------------------------- */

  findTemplate(id: string): Promise<ShiftTemplate | undefined> {
    return first(
      this.knex.from(`${S}.att_shift_templates`).select('*').where({ id }),
    );
  }

  listTemplates(
    branchId: string | undefined,
    includeInactive: boolean,
    scope: DataScope,
  ): Promise<ShiftTemplate[]> {
    const query = this.knex.from(`${S}.att_shift_templates`).select('*');

    if (branchId) void query.where({ branch_id: branchId });
    if (!includeInactive) void query.where({ is_active: true });

    applyBranchScope(query, 'branch_id', scope);

    return many(query.orderBy('start_time', 'asc').orderBy('name', 'asc'));
  }

  async createTemplate(data: Record<string, unknown>): Promise<string> {
    const [row] = await this.knex(`att_shift_templates`)
      .withSchema(S)
      .insert(data)
      .returning<{ id: string }[]>('id');

    return row?.id ?? '';
  }

  async updateTemplate(
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await this.knex(`att_shift_templates`)
      .withSchema(S)
      .where({ id })
      .update(data);
  }

  /* ---------------------------------------------------------------- */
  /* Shift assignments                                                 */
  /* ---------------------------------------------------------------- */

  /*
   * Local date + local times of the branch → timestamptz.
   * end ≤ start → the shift ends the next day.
   */
  async plannedWindow(
    workDate: string,
    startTime: string,
    endTime: string,
    timezone: string,
  ): Promise<{ start: Date; end: Date }> {
    const result = await this.knex.raw<{ rows: { s: Date; e: Date }[] }>(
      `SELECT ((?::date + ?::time) AT TIME ZONE ?) AS s,
              ((?::date + ?::time
                + CASE WHEN ?::time <= ?::time THEN interval '1 day' ELSE interval '0' END)
               AT TIME ZONE ?) AS e`,
      [
        workDate,
        startTime,
        timezone,
        workDate,
        endTime,
        endTime,
        startTime,
        timezone,
      ],
    );

    const row = result.rows[0];

    if (!row) throw new Error('Could not compute the shift window.');

    return { start: row.s, end: row.e };
  }

  async hasOverlap(
    db: Db,
    employeeId: string,
    start: Date,
    end: Date,
  ): Promise<boolean> {
    const row = await first(
      db
        .from(`${S}.att_shift_assignments`)
        .select('id')
        .where({ employee_id: employeeId })
        .where('planned_start_at', '<', end)
        .where('planned_end_at', '>', start),
    );

    return row !== undefined;
  }

  async insertAssignment(
    db: Db,
    data: Record<string, unknown>,
  ): Promise<string> {
    const [row] = await db(`att_shift_assignments`)
      .withSchema(S)
      .insert(data)
      .returning<{ id: string }[]>('id');

    return row?.id ?? '';
  }

  findAssignment(id: string): Promise<ShiftAssignment | undefined> {
    return first(
      this.knex.from(`${S}.att_shift_assignments`).select('*').where({ id }),
    );
  }

  findAssignmentView(id: string): Promise<ShiftAssignmentView | undefined> {
    return first(this.assignmentViewQuery().where('a.id', id));
  }

  async deleteAssignment(id: string): Promise<void> {
    await this.knex(`att_shift_assignments`)
      .withSchema(S)
      .where({ id })
      .delete();
  }

  countAssignmentPunches(id: string): Promise<number> {
    return countOf(
      this.knex
        .from(`${S}.att_check_ins`)
        .where({ shift_assignment_id: id })
        .whereNull('voided_at'),
    );
  }

  listAssignments(
    filters: RangeFilters,
    scope: DataScope,
  ): Promise<ShiftAssignmentView[]> {
    const query = this.assignmentViewQuery()
      .where('a.work_date', '>=', filters.date_from)
      .where('a.work_date', '<=', filters.date_to);

    if (filters.branch_id) void query.where('a.branch_id', filters.branch_id);
    if (filters.employee_id)
      void query.where('a.employee_id', filters.employee_id);

    applyBranchScope(query, 'a.branch_id', scope);

    return many(
      query.orderBy('a.work_date', 'asc').orderBy('a.planned_start_at', 'asc'),
    );
  }

  /*
   * The assignment a punch belongs to: from 4 h before the start to
   * 6 h after the end; the closest start wins.
   */
  findAssignmentAt(
    employeeId: string,
    at: Date | string,
  ): Promise<ShiftAssignment | undefined> {
    return first(
      this.knex
        .from(`${S}.att_shift_assignments`)
        .select('*')
        .where({ employee_id: employeeId })
        .whereRaw(
          "?::timestamptz BETWEEN planned_start_at - interval '4 hours' AND planned_end_at + interval '6 hours'",
          [at],
        )
        .orderByRaw(
          'abs(extract(epoch FROM (?::timestamptz - planned_start_at)))',
          [at],
        ),
    );
  }

  findDayAssignment(
    employeeId: string,
    workDate: string,
    db: Db = this.knex,
  ): Promise<ShiftAssignment | undefined> {
    return first(
      db
        .from(`${S}.att_shift_assignments`)
        .select('*')
        .where({ employee_id: employeeId, work_date: workDate })
        .orderBy('planned_start_at', 'asc'),
    );
  }

  listAssignmentDays(
    filters: RangeFilters,
  ): Promise<{ employee_id: string; work_date: string }[]> {
    const query = this.knex
      .from(`${S}.att_shift_assignments`)
      .distinct('employee_id', 'work_date')
      .where('branch_id', filters.branch_id as string)
      .where('work_date', '>=', filters.date_from)
      .where('work_date', '<=', filters.date_to);

    if (filters.employee_id)
      void query.where({ employee_id: filters.employee_id });

    return many(query);
  }

  /* ---------------------------------------------------------------- */
  /* Punches                                                           */
  /* ---------------------------------------------------------------- */

  findCheckIn(id: string): Promise<CheckIn | undefined> {
    return first(
      this.knex.from(`${S}.att_check_ins`).select('*').where({ id }),
    );
  }

  findByClientId(clientId: string): Promise<CheckIn | undefined> {
    return first(
      this.knex
        .from(`${S}.att_check_ins`)
        .select('*')
        .where({ client_generated_id: clientId }),
    );
  }

  /*
   * The latest valid punch of the employee after "since" (to keep a
   * night shift on the day it started).
   */
  findLastPunchSince(
    employeeId: string,
    since: Date,
    db: Db = this.knex,
  ): Promise<CheckIn | undefined> {
    return first(
      db
        .from(`${S}.att_check_ins`)
        .select('*')
        .where({ employee_id: employeeId })
        .whereNull('voided_at')
        .where('occurred_at', '>=', since)
        .orderBy('occurred_at', 'desc'),
    );
  }

  listDayPunches(
    employeeId: string,
    workDate: string,
    db: Db = this.knex,
  ): Promise<CheckIn[]> {
    return many(
      db
        .from(`${S}.att_check_ins`)
        .select('*')
        .where({ employee_id: employeeId, work_date: workDate })
        .whereNull('voided_at')
        .orderBy('occurred_at', 'asc')
        .orderBy('created_at', 'asc'),
    );
  }

  async insertCheckIn(db: Db, data: Record<string, unknown>): Promise<CheckIn> {
    const [row] = await db(`att_check_ins`)
      .withSchema(S)
      .insert(data)
      .returning<CheckIn[]>('*');

    if (!row) throw new Error('Failed to save the punch.');

    return row;
  }

  async voidCheckIn(db: Db, id: string, correctionId: string): Promise<void> {
    await db(`att_check_ins`).withSchema(S).where({ id }).update({
      voided_at: this.knex.fn.now(),
      voided_by_correction_id: correctionId,
    });
  }

  listCheckIns(
    filters: RangeFilters,
    scope: DataScope,
  ): Promise<
    (CheckIn & { employee_code: string; employee_full_name: string })[]
  > {
    const query = this.knex
      .from(`${S}.att_check_ins as c`)
      .join(`${S}.hr_employees as e`, 'e.id', 'c.employee_id')
      .select('c.*', 'e.employee_code', 'e.full_name as employee_full_name')
      .where('c.work_date', '>=', filters.date_from)
      .where('c.work_date', '<=', filters.date_to);

    if (filters.branch_id) void query.where('c.branch_id', filters.branch_id);
    if (filters.employee_id)
      void query.where('c.employee_id', filters.employee_id);

    applyBranchScope(query, 'c.branch_id', scope);

    return many(query.orderBy('c.occurred_at', 'asc'));
  }

  listMyCheckIns(
    employeeId: string,
    from: string,
    to: string,
  ): Promise<CheckIn[]> {
    return many(
      this.knex
        .from(`${S}.att_check_ins`)
        .select('*')
        .where({ employee_id: employeeId })
        .where('work_date', '>=', from)
        .where('work_date', '<=', to)
        .orderBy('occurred_at', 'asc'),
    );
  }

  listPunchDays(
    filters: RangeFilters,
  ): Promise<{ employee_id: string; work_date: string }[]> {
    const query = this.knex
      .from(`${S}.att_check_ins`)
      .distinct('employee_id', 'work_date')
      .where('branch_id', filters.branch_id as string)
      .where('work_date', '>=', filters.date_from)
      .where('work_date', '<=', filters.date_to);

    if (filters.employee_id)
      void query.where({ employee_id: filters.employee_id });

    return many(query);
  }

  /* ---------------------------------------------------------------- */
  /* Corrections                                                       */
  /* ---------------------------------------------------------------- */

  async insertCorrection(data: Record<string, unknown>): Promise<string> {
    const [row] = await this.knex(`att_correction_requests`)
      .withSchema(S)
      .insert(data)
      .returning<{ id: string }[]>('id');

    return row?.id ?? '';
  }

  findCorrection(
    id: string,
    db: Db = this.knex,
  ): Promise<CorrectionRequest | undefined> {
    const query = db
      .from(`${S}.att_correction_requests`)
      .select('*')
      .where({ id });

    if (db !== this.knex) void query.forUpdate();

    return first(query);
  }

  findCorrectionView(id: string): Promise<CorrectionRequestView | undefined> {
    return first(this.correctionViewQuery().where('r.id', id));
  }

  hasPendingCorrectionFor(checkInId: string): Promise<boolean> {
    return first(
      this.knex
        .from(`${S}.att_correction_requests`)
        .select('id')
        .where({ check_in_id: checkInId, status: 'pending_approval' }),
    ).then((row) => row !== undefined);
  }

  async updateCorrection(
    db: Db,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await db(`att_correction_requests`)
      .withSchema(S)
      .where({ id })
      .update(data);
  }

  async listCorrections(
    filters: ApprovalFilters,
    scope: DataScope | null,
  ): Promise<{ items: CorrectionRequestView[]; total: number }> {
    const build = () => {
      const query = this.correctionViewQuery();
      this.applyApprovalFilters(query, 'r', filters);
      if (scope) applyBranchScope(query, 'r.branch_id', scope);
      return query;
    };

    const [items, total] = await Promise.all([
      many<CorrectionRequestView>(
        build()
          .orderBy('r.created_at', 'desc')
          .limit(filters.limit)
          .offset(filters.offset),
      ),
      countOf(build().clearSelect()),
    ]);

    return { items, total };
  }

  /* ---------------------------------------------------------------- */
  /* Daily summaries                                                   */
  /* ---------------------------------------------------------------- */

  /*
   * Removes the summary (and a not-yet-approved overtime) of a day.
   */
  async deleteDay(db: Db, employeeId: string, workDate: string): Promise<void> {
    await db('att_daily_summaries')
      .withSchema(S)
      .where({ employee_id: employeeId, work_date: workDate })
      .delete();
    await db('att_overtime_records')
      .withSchema(S)
      .where({ employee_id: employeeId, work_date: workDate })
      .whereNot('status', 'approved')
      .delete();
  }

  findApprovedLeaveOn(
    db: Db,
    employeeId: string,
    date: string,
  ): Promise<{ id: string } | undefined> {
    return first(
      db
        .from(`${S}.att_leave_requests`)
        .select('id')
        .where({ employee_id: employeeId, status: 'approved' })
        .where('start_date', '<=', date)
        .where('end_date', '>=', date),
    );
  }

  async sumApprovedShortLeaveMinutes(
    db: Db,
    employeeId: string,
    date: string,
  ): Promise<number> {
    const row = await first<{ total: number }>(
      db
        .from(`${S}.att_short_leave_requests`)
        .select(db.raw('coalesce(sum(minutes), 0)::int AS total'))
        .where({
          employee_id: employeeId,
          request_date: date,
          status: 'approved',
        }),
    );

    return Number(row?.total ?? 0);
  }

  /*
   * FR-ATT-026 — a month is locked once its sheet is approved.
   */
  async isMonthLocked(
    db: Db,
    employeeId: string,
    date: string,
  ): Promise<boolean> {
    const row = await first(
      db
        .from(`${S}.att_monthly_sheets`)
        .select('id')
        .where({ employee_id: employeeId, status: 'approved' })
        .whereRaw("period_month = date_trunc('month', ?::date)::date", [date]),
    );

    return row !== undefined;
  }

  async upsertSummary(db: Db, data: Record<string, unknown>): Promise<void> {
    await db(`att_daily_summaries`)
      .withSchema(S)
      .insert(data)
      .onConflict(['employee_id', 'work_date'])
      .merge();
  }

  async listSummaries(
    filters: RangeFilters & { status?: string; limit: number; offset: number },
    scope: DataScope | null,
  ): Promise<{ items: DailySummaryView[]; total: number }> {
    const build = () => {
      const query = this.knex
        .from(`${S}.att_daily_summaries as s`)
        .join(`${S}.hr_employees as e`, 'e.id', 's.employee_id')
        .select('s.*', 'e.employee_code', 'e.full_name as employee_full_name')
        .where('s.work_date', '>=', filters.date_from)
        .where('s.work_date', '<=', filters.date_to);

      if (filters.branch_id) void query.where('s.branch_id', filters.branch_id);
      if (filters.employee_id)
        void query.where('s.employee_id', filters.employee_id);
      if (filters.status) void query.where('s.status', filters.status);
      if (scope) applyBranchScope(query, 's.branch_id', scope);

      return query;
    };

    const [items, total] = await Promise.all([
      many<DailySummaryView>(
        build()
          .orderBy('s.work_date', 'desc')
          .orderBy('e.full_name', 'asc')
          .limit(filters.limit)
          .offset(filters.offset),
      ),
      countOf(build().clearSelect()),
    ]);

    return { items, total };
  }

  findSummary(
    employeeId: string,
    workDate: string,
  ): Promise<DailySummary | undefined> {
    return first(
      this.knex
        .from(`${S}.att_daily_summaries`)
        .select('*')
        .where({ employee_id: employeeId, work_date: workDate }),
    );
  }

  /* ---------------------------------------------------------------- */
  /* Overtime                                                          */
  /* ---------------------------------------------------------------- */

  findOvertime(
    id: string,
    db: Db = this.knex,
  ): Promise<OvertimeRecord | undefined> {
    const query = db
      .from(`${S}.att_overtime_records`)
      .select('*')
      .where({ id });

    if (db !== this.knex) void query.forUpdate();

    return first(query);
  }

  findOvertimeView(id: string): Promise<OvertimeRecordView | undefined> {
    return first(this.overtimeViewQuery().where('o.id', id));
  }

  findDayOvertime(
    db: Db,
    employeeId: string,
    workDate: string,
  ): Promise<OvertimeRecord | undefined> {
    return first(
      db
        .from(`${S}.att_overtime_records`)
        .select('*')
        .where({ employee_id: employeeId, work_date: workDate }),
    );
  }

  async insertOvertime(db: Db, data: Record<string, unknown>): Promise<void> {
    await db(`att_overtime_records`).withSchema(S).insert(data);
  }

  async updateOvertime(
    db: Db,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await db(`att_overtime_records`).withSchema(S).where({ id }).update(data);
  }

  async deleteOvertime(db: Db, id: string): Promise<void> {
    await db(`att_overtime_records`).withSchema(S).where({ id }).delete();
  }

  async listOvertime(
    filters: ApprovalFilters,
    scope: DataScope,
  ): Promise<{ items: OvertimeRecordView[]; total: number }> {
    const build = () => {
      const query = this.overtimeViewQuery();
      this.applyApprovalFilters(query, 'o', filters);
      applyBranchScope(query, 'o.branch_id', scope);
      return query;
    };

    const [items, total] = await Promise.all([
      many<OvertimeRecordView>(
        build()
          .orderBy('o.work_date', 'desc')
          .limit(filters.limit)
          .offset(filters.offset),
      ),
      countOf(build().clearSelect()),
    ]);

    return { items, total };
  }

  /* ---------------------------------------------------------------- */

  private applyApprovalFilters(
    query: Knex.QueryBuilder,
    alias: string,
    filters: ApprovalFilters,
  ): void {
    if (filters.branch_id)
      void query.where(`${alias}.branch_id`, filters.branch_id);
    if (filters.employee_id)
      void query.where(`${alias}.employee_id`, filters.employee_id);
    if (filters.status) void query.where(`${alias}.status`, filters.status);
    if (filters.date_from)
      void query.where(`${alias}.work_date`, '>=', filters.date_from);
    if (filters.date_to)
      void query.where(`${alias}.work_date`, '<=', filters.date_to);
  }

  private assignmentViewQuery(): Knex.QueryBuilder {
    return this.knex
      .from(`${S}.att_shift_assignments as a`)
      .join(`${S}.hr_employees as e`, 'e.id', 'a.employee_id')
      .join(`${S}.att_shift_templates as t`, 't.id', 'a.shift_template_id')
      .select(
        'a.*',
        'e.employee_code',
        'e.full_name as employee_full_name',
        't.name as shift_template_name',
      );
  }

  private correctionViewQuery(): Knex.QueryBuilder {
    return this.knex
      .from(`${S}.att_correction_requests as r`)
      .join(`${S}.hr_employees as e`, 'e.id', 'r.employee_id')
      .select('r.*', 'e.employee_code', 'e.full_name as employee_full_name');
  }

  private overtimeViewQuery(): Knex.QueryBuilder {
    return this.knex
      .from(`${S}.att_overtime_records as o`)
      .join(`${S}.hr_employees as e`, 'e.id', 'o.employee_id')
      .select('o.*', 'e.employee_code', 'e.full_name as employee_full_name');
  }
}
