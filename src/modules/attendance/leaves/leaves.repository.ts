import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { applyBranchScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';

import type {
  LeaveBalance,
  LeaveEntitlement,
  LeaveRequest,
  LeaveRequestStatus,
  LeaveRequestView,
  LeaveType,
  LedgerLine,
  ShortLeavePeriod,
  ShortLeaveRequest,
  ShortLeaveRequestView,
} from './leaves.types';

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

export interface RequestFilters {
  branch_id?: string;
  employee_id?: string;
  status?: LeaveRequestStatus;
  date_from?: string;
  date_to?: string;
  limit: number;
  offset: number;
}

@Injectable()
export class LeavesRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  get knex(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ leave types --------------------- */

  listTypes(includeInactive: boolean): Promise<LeaveType[]> {
    const query = this.knex.from(`${S}.att_leave_types`).select('*');

    if (!includeInactive) void query.where({ is_active: true });

    return many(query.orderBy('sort_order', 'asc').orderBy('name', 'asc'));
  }

  findType(id: string, db: Db = this.knex): Promise<LeaveType | undefined> {
    return first(db.from(`${S}.att_leave_types`).select('*').where({ id }));
  }

  findTypeByCode(code: string): Promise<LeaveType | undefined> {
    return first(
      this.knex.from(`${S}.att_leave_types`).select('*').where({ code }),
    );
  }

  findConversionTarget(db: Db = this.knex): Promise<LeaveType | undefined> {
    return first(
      db
        .from(`${S}.att_leave_types`)
        .select('*')
        .where({ is_conversion_target: true, is_active: true }),
    );
  }

  countTypes(): Promise<number> {
    return countOf(this.knex.from(`${S}.att_leave_types`));
  }

  async insertType(data: Record<string, unknown>): Promise<string> {
    const [row] = await this.knex('att_leave_types')
      .withSchema(S)
      .insert(data)
      .returning<{ id: string }[]>('id');

    return row?.id ?? '';
  }

  async updateType(id: string, data: Record<string, unknown>): Promise<void> {
    await this.knex('att_leave_types').withSchema(S).where({ id }).update(data);
  }

  /* ------------------------------ entitlements -------------------- */

  findEntitlementById(id: string): Promise<LeaveEntitlement | undefined> {
    return first(
      this.knex.from(`${S}.att_leave_entitlements`).select('*').where({ id }),
    );
  }

  /*
   * Locked when a transaction is given.
   */
  findEntitlement(
    db: Db,
    employeeId: string,
    leaveTypeId: string,
    year: number,
  ): Promise<LeaveEntitlement | undefined> {
    const query = db
      .from(`${S}.att_leave_entitlements`)
      .select('*')
      .where({ employee_id: employeeId, leave_type_id: leaveTypeId, year });

    if (db !== this.knex) void query.forUpdate();

    return first(query);
  }

  async insertEntitlement(
    db: Db,
    data: Record<string, unknown>,
  ): Promise<LeaveEntitlement> {
    const [row] = await db('att_leave_entitlements')
      .withSchema(S)
      .insert(data)
      .returning<LeaveEntitlement[]>('*');

    if (!row) throw new Error('Failed to allocate the balance.');

    return row;
  }

  async updateEntitlement(
    db: Db,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await db('att_leave_entitlements').withSchema(S).where({ id }).update(data);
  }

  /*
   * Employees (not terminated) of the scope / branch without this
   * balance yet.
   */
  listEmployeesWithoutEntitlement(
    leaveTypeId: string,
    year: number,
    branchId: string | undefined,
    scope: DataScope,
  ): Promise<{ id: string; branch_id: string }[]> {
    const query = this.knex
      .from(`${S}.hr_employees as e`)
      .select('e.id', 'e.branch_id')
      .whereNot('e.employment_status', 'terminated')
      .whereNotExists(function () {
        void this.select('x.id')
          .from(`${S}.att_leave_entitlements as x`)
          .whereRaw('x.employee_id = e.id')
          .where('x.leave_type_id', leaveTypeId)
          .where('x.year', year);
      });

    if (branchId) void query.where('e.branch_id', branchId);

    applyBranchScope(query, 'e.branch_id', scope);

    return many(query);
  }

  listBalances(employeeId: string, year: number): Promise<LeaveBalance[]> {
    return many(
      this.knex
        .from(`${S}.att_leave_types as t`)
        .leftJoin(`${S}.att_leave_entitlements as n`, (join) => {
          join
            .on('n.leave_type_id', '=', 't.id')
            .andOnVal('n.employee_id', '=', employeeId)
            .andOnVal('n.year', '=', year);
        })
        .select(
          't.id as leave_type_id',
          't.code as leave_type_code',
          't.name as leave_type_name',
          't.is_paid',
          'n.id as entitlement_id',
          this.knex.raw('?::int as year', [year]),
          this.knex.raw(
            'coalesce(n.allocated_days, 0)::numeric(6,2)::text as allocated_days',
          ),
          this.knex.raw(
            'coalesce(n.used_days, 0)::numeric(6,2)::text as used_days',
          ),
          this.knex.raw(
            '(coalesce(n.allocated_days, 0) - coalesce(n.used_days, 0))::numeric(6,2)::text as available_days',
          ),
          this.knex.raw(
            `(SELECT coalesce(sum(r.days_count), 0)::numeric(6,2)::text FROM ${S}.att_leave_requests r
              WHERE r.employee_id = ? AND r.leave_type_id = t.id
                AND r.status IN ('pending_hr', 'pending_manager')
                AND extract(year FROM r.start_date) = ?) as pending_days`,
            [employeeId, year],
          ),
        )
        .where('t.is_active', true)
        .orderBy('t.sort_order', 'asc'),
    );
  }

  /* ------------------------------ ledger -------------------------- */

  async insertLedger(db: Db, data: Record<string, unknown>): Promise<void> {
    await db('att_leave_ledger').withSchema(S).insert(data);
  }

  async listLedger(
    filters: {
      employee_id?: string;
      leave_type_id?: string;
      year?: number;
      limit: number;
      offset: number;
    },
    scope: DataScope | null,
  ): Promise<{ items: LedgerLine[]; total: number }> {
    const build = () => {
      const query = this.knex
        .from(`${S}.att_leave_ledger as l`)
        .join(`${S}.att_leave_types as t`, 't.id', 'l.leave_type_id')
        .join(`${S}.hr_employees as e`, 'e.id', 'l.employee_id')
        .select('l.*', 't.name as leave_type_name');

      if (filters.employee_id)
        void query.where('l.employee_id', filters.employee_id);
      if (filters.leave_type_id)
        void query.where('l.leave_type_id', filters.leave_type_id);
      if (filters.year) void query.where('l.year', filters.year);
      if (scope) applyBranchScope(query, 'e.branch_id', scope);

      return query;
    };

    const [items, total] = await Promise.all([
      many<LedgerLine>(
        build()
          .orderBy('l.occurred_at', 'desc')
          .limit(filters.limit)
          .offset(filters.offset),
      ),
      countOf(build().clearSelect()),
    ]);

    return { items, total };
  }

  /* ------------------------------ leave requests ------------------ */

  async insertLeaveRequest(data: Record<string, unknown>): Promise<string> {
    const [row] = await this.knex('att_leave_requests')
      .withSchema(S)
      .insert(data)
      .returning<{ id: string }[]>('id');

    return row?.id ?? '';
  }

  findLeaveRequest(
    id: string,
    db: Db = this.knex,
  ): Promise<LeaveRequest | undefined> {
    const query = db.from(`${S}.att_leave_requests`).select('*').where({ id });

    if (db !== this.knex) void query.forUpdate();

    return first(query);
  }

  findLeaveRequestView(id: string): Promise<LeaveRequestView | undefined> {
    return first(this.leaveViewQuery().where('r.id', id));
  }

  async updateLeaveRequest(
    db: Db,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await db('att_leave_requests')
      .withSchema(S)
      .where({ id })
      .update({ ...data, updated_at: this.knex.fn.now() });
  }

  hasLeaveOverlap(
    employeeId: string,
    from: string,
    to: string,
    excludeId?: string,
  ): Promise<boolean> {
    const query = this.knex
      .from(`${S}.att_leave_requests`)
      .select('id')
      .where({ employee_id: employeeId })
      .whereIn('status', ['pending_hr', 'pending_manager', 'approved'])
      .where('start_date', '<=', to)
      .where('end_date', '>=', from);

    if (excludeId) void query.whereNot('id', excludeId);

    return first(query).then((row) => row !== undefined);
  }

  async listLeaveRequests(
    filters: RequestFilters,
    scope: DataScope | null,
  ): Promise<{ items: LeaveRequestView[]; total: number }> {
    const build = () => {
      const query = this.leaveViewQuery();

      if (filters.branch_id) void query.where('r.branch_id', filters.branch_id);
      if (filters.employee_id)
        void query.where('r.employee_id', filters.employee_id);
      if (filters.status) void query.where('r.status', filters.status);
      if (filters.date_from)
        void query.where('r.end_date', '>=', filters.date_from);
      if (filters.date_to)
        void query.where('r.start_date', '<=', filters.date_to);
      if (scope) applyBranchScope(query, 'r.branch_id', scope);

      return query;
    };

    const [items, total] = await Promise.all([
      many<LeaveRequestView>(
        build()
          .orderBy('r.start_date', 'desc')
          .limit(filters.limit)
          .offset(filters.offset),
      ),
      countOf(build().clearSelect()),
    ]);

    return { items, total };
  }

  /* ------------------------------ salary deductions --------------- */

  async insertDeduction(db: Db, data: Record<string, unknown>): Promise<void> {
    await db('hr_salary_deductions').withSchema(S).insert(data);
  }

  countAppliedDeductions(
    db: Db,
    sourceType: string,
    sourceId: string,
  ): Promise<number> {
    return countOf(
      db.from(`${S}.hr_salary_deductions`).where({
        source_type: sourceType,
        source_id: sourceId,
        status: 'applied',
      }),
    );
  }

  async cancelDeductions(
    db: Db,
    sourceType: string,
    sourceId: string,
  ): Promise<void> {
    await db('hr_salary_deductions')
      .withSchema(S)
      .where({
        source_type: sourceType,
        source_id: sourceId,
        status: 'pending',
      })
      .update({ status: 'cancelled', updated_at: this.knex.fn.now() });
  }

  /* ------------------------------ short leaves -------------------- */

  async insertShortLeave(data: Record<string, unknown>): Promise<string> {
    const [row] = await this.knex('att_short_leave_requests')
      .withSchema(S)
      .insert(data)
      .returning<{ id: string }[]>('id');

    return row?.id ?? '';
  }

  findShortLeave(
    id: string,
    db: Db = this.knex,
  ): Promise<ShortLeaveRequest | undefined> {
    const query = db
      .from(`${S}.att_short_leave_requests`)
      .select('*')
      .where({ id });

    if (db !== this.knex) void query.forUpdate();

    return first(query);
  }

  findShortLeaveView(id: string): Promise<ShortLeaveRequestView | undefined> {
    return first(this.shortViewQuery().where('r.id', id));
  }

  async updateShortLeave(
    db: Db,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await db('att_short_leave_requests')
      .withSchema(S)
      .where({ id })
      .update({ ...data, updated_at: this.knex.fn.now() });
  }

  hasShortLeaveOverlap(
    employeeId: string,
    date: string,
    start: string,
    end: string,
  ): Promise<boolean> {
    return first(
      this.knex
        .from(`${S}.att_short_leave_requests`)
        .select('id')
        .where({ employee_id: employeeId, request_date: date })
        .whereIn('status', ['pending_hr', 'pending_manager', 'approved'])
        .where('start_time', '<', end)
        .where('end_time', '>', start),
    ).then((row) => row !== undefined);
  }

  async listShortLeaves(
    filters: RequestFilters,
    scope: DataScope | null,
  ): Promise<{ items: ShortLeaveRequestView[]; total: number }> {
    const build = () => {
      const query = this.shortViewQuery();

      if (filters.branch_id) void query.where('r.branch_id', filters.branch_id);
      if (filters.employee_id)
        void query.where('r.employee_id', filters.employee_id);
      if (filters.status) void query.where('r.status', filters.status);
      if (filters.date_from)
        void query.where('r.request_date', '>=', filters.date_from);
      if (filters.date_to)
        void query.where('r.request_date', '<=', filters.date_to);
      if (scope) applyBranchScope(query, 'r.branch_id', scope);

      return query;
    };

    const [items, total] = await Promise.all([
      many<ShortLeaveRequestView>(
        build()
          .orderBy('r.request_date', 'desc')
          .limit(filters.limit)
          .offset(filters.offset),
      ),
      countOf(build().clearSelect()),
    ]);

    return { items, total };
  }

  findPeriod(
    db: Db,
    employeeId: string,
    periodMonth: string,
  ): Promise<ShortLeavePeriod | undefined> {
    return first(
      db
        .from(`${S}.att_short_leave_periods`)
        .select('*')
        .where({ employee_id: employeeId, period_month: periodMonth }),
    );
  }

  async insertPeriod(db: Db, data: Record<string, unknown>): Promise<string> {
    const [row] = await db('att_short_leave_periods')
      .withSchema(S)
      .insert(data)
      .returning<{ id: string }[]>('id');

    return row?.id ?? '';
  }

  /*
   * Employees of the branch with short leaves in the month or minutes
   * carried from the previous month.
   */
  async listConversionEmployees(
    branchId: string,
    monthStart: string,
    previousMonth: string,
  ): Promise<string[]> {
    const result = await this.knex.raw<{ rows: { employee_id: string }[] }>(
      `SELECT DISTINCT r.employee_id FROM ${S}.att_short_leave_requests r
         JOIN ${S}.hr_employees e ON e.id = r.employee_id
        WHERE r.branch_id = ? AND e.branch_id = ? AND r.request_date >= ?::date
          AND r.request_date < (?::date + interval '1 month')
       UNION
       SELECT p.employee_id FROM ${S}.att_short_leave_periods p
         JOIN ${S}.hr_employees e ON e.id = p.employee_id
        WHERE p.branch_id = ? AND e.branch_id = ? AND p.period_month = ?::date AND p.carried_out_minutes > 0`,
      [
        branchId,
        branchId,
        monthStart,
        monthStart,
        branchId,
        branchId,
        previousMonth,
      ],
    );

    return result.rows.map((row) => row.employee_id);
  }

  listMonthShortLeaves(
    db: Db,
    employeeId: string,
    monthStart: string,
  ): Promise<ShortLeaveRequest[]> {
    return many(
      db
        .from(`${S}.att_short_leave_requests`)
        .select('*')
        .where({ employee_id: employeeId })
        .where('request_date', '>=', monthStart)
        .whereRaw("request_date < (?::date + interval '1 month')", [
          monthStart,
        ]),
    );
  }

  /* ------------------------------ views --------------------------- */

  private leaveViewQuery(): Knex.QueryBuilder {
    return this.knex
      .from(`${S}.att_leave_requests as r`)
      .join(`${S}.hr_employees as e`, 'e.id', 'r.employee_id')
      .join(`${S}.att_leave_types as t`, 't.id', 'r.leave_type_id')
      .select(
        'r.*',
        'e.employee_code',
        'e.full_name as employee_full_name',
        't.code as leave_type_code',
        't.name as leave_type_name',
        't.is_paid',
      );
  }

  private shortViewQuery(): Knex.QueryBuilder {
    return this.knex
      .from(`${S}.att_short_leave_requests as r`)
      .join(`${S}.hr_employees as e`, 'e.id', 'r.employee_id')
      .select('r.*', 'e.employee_code', 'e.full_name as employee_full_name');
  }
}
