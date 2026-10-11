import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { applyBranchScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';

import type {
  SwapColleagueShift,
  ShiftSwapRequest,
  ShiftSwapView,
  SwapAssignmentRow,
  SwapEmployeeRow,
  SwapStatus,
} from './shift-swaps.types';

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

@Injectable()
export class ShiftSwapsRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  get knex(): Knex {
    return this.databaseService.getConnection();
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

  /*
   * Working colleagues of the branch (for the swap picker).
   */
  listColleagues(
    branchId: string,
    excludeEmployeeId: string,
  ): Promise<
    {
      id: string;
      full_name: string;
      employee_code: string;
      position_title: string | null;
    }[]
  > {
    return many(
      this.knex
        .from(`${S}.hr_employees as e`)
        .leftJoin(`${S}.hr_positions as p`, 'p.id', 'e.position_id')
        .select(
          'e.id',
          'e.full_name',
          'e.employee_code',
          'p.title as position_title',
        )
        .where('e.branch_id', branchId)
        .whereIn('e.employment_status', ['active', 'on_leave'])
        .whereNot('e.id', excludeEmployeeId)
        .orderBy('e.full_name'),
    );
  }

  listFutureShifts(
    employeeIds: string[],
    until: Date,
  ): Promise<(SwapColleagueShift & { employee_id: string })[]> {
    if (employeeIds.length === 0) return Promise.resolve([]);

    return many(
      this.knex
        .from(`${S}.att_shift_assignments as a`)
        .leftJoin(
          `${S}.att_shift_templates as t`,
          't.id',
          'a.shift_template_id',
        )
        .select(
          'a.id',
          'a.employee_id',
          'a.work_date',
          'a.planned_start_at',
          'a.planned_end_at',
          't.name as shift_name',
        )
        .whereIn('a.employee_id', employeeIds)
        .where('a.planned_start_at', '>', this.knex.fn.now())
        .where('a.planned_start_at', '<', until)
        .orderBy('a.planned_start_at'),
    );
  }

  /*
   * Employees (of the list) with a shift overlapping the window.
   */
  async busyEmployees(
    employeeIds: string[],
    start: Date,
    end: Date,
  ): Promise<Set<string>> {
    if (employeeIds.length === 0) return new Set();

    const rows = await many<{ employee_id: string }>(
      this.knex
        .from(`${S}.att_shift_assignments`)
        .distinct('employee_id')
        .whereIn('employee_id', employeeIds)
        .where('planned_start_at', '<', end)
        .where('planned_end_at', '>', start),
    );

    return new Set(rows.map((row) => row.employee_id));
  }

  findEmployee(id: string): Promise<SwapEmployeeRow | undefined> {
    return first(
      this.knex
        .from(`${S}.hr_employees`)
        .select('id', 'branch_id', 'employment_status')
        .where({ id }),
    );
  }

  findAssignment(db: Db, id: string): Promise<SwapAssignmentRow | undefined> {
    const query = db
      .from(`${S}.att_shift_assignments`)
      .select(
        'id',
        'employee_id',
        'branch_id',
        'work_date',
        'planned_start_at',
        'planned_end_at',
      )
      .where({ id });

    if (db !== this.knex) void query.forUpdate();

    return first(query);
  }

  /*
   * Another shift of the employee in the window (ignoring the given
   * assignments, which are being exchanged).
   */
  async hasConflict(
    db: Db,
    employeeId: string,
    start: Date,
    end: Date,
    ignoreIds: string[],
  ): Promise<boolean> {
    const query = db
      .from(`${S}.att_shift_assignments`)
      .select('id')
      .where({ employee_id: employeeId })
      .where('planned_start_at', '<', end)
      .where('planned_end_at', '>', start);

    if (ignoreIds.length > 0) void query.whereNotIn('id', ignoreIds);

    return (await first(query)) !== undefined;
  }

  /*
   * Closed month for the employee: approved attendance sheet or a
   * payroll run waiting approval / approved.
   */
  async isClosed(db: Db, employeeId: string, date: string): Promise<boolean> {
    const sheet = await first(
      db
        .from(`${S}.att_monthly_sheets`)
        .select('id')
        .where({ employee_id: employeeId, status: 'approved' })
        .whereRaw("period_month = date_trunc('month', ?::date)::date", [date]),
    );

    if (sheet) return true;

    const run = await first(
      db
        .from(`${S}.hr_payroll_runs`)
        .select('id')
        .whereIn('status', ['pending_approval', 'posted'])
        .whereRaw("period_month = date_trunc('month', ?::date)::date", [date]),
    );

    return run !== undefined;
  }

  async hasCheckIns(db: Db, assignmentIds: string[]): Promise<boolean> {
    const row = await first(
      db
        .from(`${S}.att_check_ins`)
        .select('id')
        .whereIn('shift_assignment_id', assignmentIds),
    );

    return row !== undefined;
  }

  async moveAssignment(db: Db, id: string, employeeId: string): Promise<void> {
    await db('att_shift_assignments')
      .withSchema(S)
      .where({ id })
      .update({ employee_id: employeeId });
  }

  async insertRequest(db: Db, data: Record<string, unknown>): Promise<string> {
    const [row] = await db('hr_shift_swap_requests')
      .withSchema(S)
      .insert(data)
      .returning<{ id: string }[]>('id');

    return row?.id ?? '';
  }

  findRequest(db: Db, id: string): Promise<ShiftSwapRequest | undefined> {
    const query = db
      .from(`${S}.hr_shift_swap_requests`)
      .select('*')
      .where({ id });

    if (db !== this.knex) void query.forUpdate();

    return first(query);
  }

  findView(id: string): Promise<ShiftSwapView | undefined> {
    return first(this.viewQuery().where('r.id', id));
  }

  async updateRequest(
    db: Db,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await db('hr_shift_swap_requests')
      .withSchema(S)
      .where({ id })
      .update({ ...data, updated_at: this.knex.fn.now() });
  }

  /*
   * FR-HRM-007 — unanswered requests expire after 48 hours (checked
   * when read; no scheduler yet).
   */
  async expireDue(): Promise<void> {
    await this.knex('hr_shift_swap_requests')
      .withSchema(S)
      .whereIn('status', [
        'pending_target_approval',
        'pending_manager_approval',
      ])
      .where('expires_at', '<', this.knex.fn.now())
      .update({ status: 'expired', updated_at: this.knex.fn.now() });
  }

  async list(
    filters: {
      branch_id?: string;
      status?: SwapStatus;
      employee_id?: string;
      limit: number;
      offset: number;
    },
    scope: DataScope | null,
  ): Promise<{ items: ShiftSwapView[]; total: number }> {
    const apply = (query: Knex.QueryBuilder) => {
      if (filters.branch_id) void query.where('r.branch_id', filters.branch_id);
      if (filters.status) void query.where('r.status', filters.status);
      if (filters.employee_id) {
        const employeeId = filters.employee_id;
        void query.where((builder) => {
          void builder
            .where('r.requester_employee_id', employeeId)
            .orWhere('r.target_employee_id', employeeId);
        });
      }
      if (scope) applyBranchScope(query, 'r.branch_id', scope);
    };

    const itemsQuery = this.viewQuery()
      .orderBy('r.created_at', 'desc')
      .limit(filters.limit)
      .offset(filters.offset);
    apply(itemsQuery);

    const countQuery = this.knex
      .from(`${S}.hr_shift_swap_requests as r`)
      .count<{ count: string }[]>('r.id as count');
    apply(countQuery);

    const items = await many<ShiftSwapView>(itemsQuery);
    const counted: unknown = await countQuery;

    return {
      items,
      total: Number((counted as { count: string }[])[0]?.count ?? 0),
    };
  }

  private viewQuery(): Knex.QueryBuilder {
    return this.knex
      .from(`${S}.hr_shift_swap_requests as r`)
      .join(`${S}.hr_employees as re`, 're.id', 'r.requester_employee_id')
      .join(`${S}.hr_employees as te`, 'te.id', 'r.target_employee_id')
      .join(
        `${S}.att_shift_assignments as ra`,
        'ra.id',
        'r.requester_assignment_id',
      )
      .join(`${S}.att_shift_templates as rt`, 'rt.id', 'ra.shift_template_id')
      .leftJoin(
        `${S}.att_shift_assignments as ta`,
        'ta.id',
        'r.target_assignment_id',
      )
      .leftJoin(
        `${S}.att_shift_templates as tt`,
        'tt.id',
        'ta.shift_template_id',
      )
      .select(
        'r.*',
        're.employee_code as requester_code',
        're.full_name as requester_name',
        'te.employee_code as target_code',
        'te.full_name as target_name',
        'ra.work_date as requester_work_date',
        'ra.planned_start_at as requester_start_at',
        'ra.planned_end_at as requester_end_at',
        'rt.name as requester_shift_name',
        'ta.work_date as target_work_date',
        'ta.planned_start_at as target_start_at',
        'ta.planned_end_at as target_end_at',
        'tt.name as target_shift_name',
      );
  }
}
