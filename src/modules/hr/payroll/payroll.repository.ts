import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';

import type {
  ContractAllowanceRow,
  DeductionRow,
  DisciplinaryRow,
  EosEmployeeRow,
  PayrollEmployeeRow,
  PayrollLineView,
  PayrollRun,
  PayrollSettings,
  SheetRow,
  SocialSecurityRate,
} from './payroll.types';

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
export class PayrollRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  get knex(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ config -------------------------- */

  async getSettings(db: Db = this.knex): Promise<PayrollSettings> {
    const row = await first<PayrollSettings>(
      db.from(`${S}.hr_payroll_settings`).select('*').where({ id: 1 }),
    );

    return row as PayrollSettings;
  }

  async updateSettings(data: Record<string, unknown>): Promise<void> {
    await this.knex('hr_payroll_settings')
      .withSchema(S)
      .where({ id: 1 })
      .update(data);
  }

  listRates(): Promise<SocialSecurityRate[]> {
    return many(
      this.knex
        .from(`${S}.hr_social_security_rates`)
        .select('*')
        .orderBy('effective_from', 'desc'),
    );
  }

  /*
   * BR-HRM-12 — the rate in force on the date.
   */
  findRateOn(
    date: string,
    db: Db = this.knex,
  ): Promise<SocialSecurityRate | undefined> {
    return first(
      db
        .from(`${S}.hr_social_security_rates`)
        .select('*')
        .where('effective_from', '<=', date)
        .orderBy('effective_from', 'desc'),
    );
  }

  findRateByDate(date: string): Promise<SocialSecurityRate | undefined> {
    return first(
      this.knex
        .from(`${S}.hr_social_security_rates`)
        .select('*')
        .where({ effective_from: date }),
    );
  }

  async insertRate(data: Record<string, unknown>): Promise<string> {
    const [row] = await this.knex('hr_social_security_rates')
      .withSchema(S)
      .insert(data)
      .returning<{ id: string }[]>('id');

    return row?.id ?? '';
  }

  /* ------------------------------ runs ---------------------------- */

  findHeadOffice(): Promise<{ id: string; currency_code: string } | undefined> {
    return first(
      this.knex
        .from(`${S}.branches`)
        .select('id', 'currency_code')
        .where({ is_head_office: true }),
    );
  }

  findOpenRun(periodMonth: string): Promise<PayrollRun | undefined> {
    return first(
      this.knex
        .from(`${S}.hr_payroll_runs`)
        .select('*')
        .where({ period_month: periodMonth })
        .whereNot('status', 'cancelled'),
    );
  }

  async insertRun(data: Record<string, unknown>): Promise<string> {
    const [row] = await this.knex('hr_payroll_runs')
      .withSchema(S)
      .insert(data)
      .returning<{ id: string }[]>('id');

    return row?.id ?? '';
  }

  findRun(id: string, db: Db = this.knex): Promise<PayrollRun | undefined> {
    const query = db.from(`${S}.hr_payroll_runs`).select('*').where({ id });

    if (db !== this.knex) void query.forUpdate();

    return first(query);
  }

  listRuns(
    year: number | undefined,
    status: string | undefined,
  ): Promise<PayrollRun[]> {
    const query = this.knex.from(`${S}.hr_payroll_runs`).select('*');

    if (year) {
      void query.whereRaw('extract(year FROM period_month) = ?', [year]);
    }

    if (status) void query.where({ status });

    return many(
      query.orderBy('period_month', 'desc').orderBy('created_at', 'desc'),
    );
  }

  async updateRun(
    db: Db,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await db('hr_payroll_runs')
      .withSchema(S)
      .where({ id })
      .update({ ...data, updated_at: this.knex.fn.now() });
  }

  /* ------------------------------ inputs -------------------------- */

  /*
   * Employees employed at some point in the month (all branches).
   */
  listPayrollEmployees(
    db: Db,
    start: string,
    end: string,
  ): Promise<PayrollEmployeeRow[]> {
    return many(
      db
        .from(`${S}.hr_employees`)
        .select(
          'id',
          'employee_code',
          'full_name',
          'branch_id',
          'hire_date',
          'termination_date',
          'employment_status',
          'base_salary',
          'currency_code',
          'social_security_enrolled',
          'bank_name',
          'bank_iban',
        )
        .where('hire_date', '<=', end)
        .where((builder) => {
          void builder
            .whereNot('employment_status', 'terminated')
            .orWhere('termination_date', '>=', start);
        })
        .orderBy('full_name', 'asc'),
    );
  }

  listSheets(db: Db, monthStart: string): Promise<SheetRow[]> {
    return many(
      db
        .from(`${S}.att_monthly_sheets`)
        .select(
          'employee_id',
          'status',
          'approved_overtime_minutes',
          'approved_overtime_weighted_minutes',
        )
        .where({ period_month: monthStart }),
    );
  }

  listPendingDeductions(db: Db, monthStart: string): Promise<DeductionRow[]> {
    return many(
      db
        .from(`${S}.hr_salary_deductions`)
        .select('id', 'employee_id', 'source_type', 'days')
        .where({ period_month: monthStart, status: 'pending' }),
    );
  }

  listApprovedActions(db: Db, monthStart: string): Promise<DisciplinaryRow[]> {
    return many(
      db
        .from(`${S}.hr_disciplinary_actions`)
        .select(
          'id',
          'employee_id',
          'action_type',
          'category',
          'reason',
          'amount',
          'days',
          'is_recurring',
        )
        .where({ period_month: monthStart, status: 'approved' })
        .whereIn('category', ['deduction', 'bonus']),
    );
  }

  /*
   * Allowances of the contract in force at the end of the month.
   */
  listContractAllowances(
    db: Db,
    start: string,
    end: string,
  ): Promise<ContractAllowanceRow[]> {
    return many(
      db
        .from(`${S}.hr_contracts`)
        .distinctOn('employee_id')
        .select('employee_id', 'allowances')
        .where('start_date', '<=', end)
        .where((builder) => {
          void builder.whereNull('end_date').orWhere('end_date', '>=', start);
        })
        .whereNot('status', 'terminated')
        .orderBy([
          { column: 'employee_id' },
          { column: 'start_date', order: 'desc' },
        ]),
    );
  }

  /* ------------------------------ end of service ------------------ */

  findEosEmployee(id: string): Promise<EosEmployeeRow | undefined> {
    return first(
      this.knex
        .from(`${S}.hr_employees`)
        .select(
          'id',
          'employee_code',
          'full_name',
          'branch_id',
          'hire_date',
          'termination_date',
          'employment_status',
          'base_salary',
          'currency_code',
        )
        .where({ id }),
    );
  }

  /*
   * Allowances of the latest contract (also an ended one).
   */
  async findLatestAllowances(
    employeeId: string,
  ): Promise<Record<string, number>> {
    const row = await first<{ allowances: Record<string, number> | null }>(
      this.knex
        .from(`${S}.hr_contracts`)
        .select('allowances')
        .where({ employee_id: employeeId })
        .orderBy('start_date', 'desc'),
    );

    return row?.allowances ?? {};
  }

  /* ------------------------------ lines --------------------------- */

  async deleteLines(db: Db, runId: string): Promise<void> {
    await db('hr_payroll_lines')
      .withSchema(S)
      .where({ payroll_run_id: runId })
      .delete();
  }

  async insertLines(db: Db, rows: Record<string, unknown>[]): Promise<void> {
    if (rows.length === 0) return;

    for (let i = 0; i < rows.length; i += 200) {
      await db('hr_payroll_lines')
        .withSchema(S)
        .insert(rows.slice(i, i + 200));
    }
  }

  listLines(
    runId: string,
    filters: {
      branch_id?: string;
      search?: string;
      limit: number;
      offset: number;
    },
  ): Promise<PayrollLineView[]> {
    const query = this.linesQuery().where('l.payroll_run_id', runId);

    if (filters.branch_id) void query.where('l.branch_id', filters.branch_id);
    if (filters.search) {
      const pattern = `%${filters.search.replace(/[%_\\]/g, '\\$&')}%`;
      void query.where((builder) => {
        void builder
          .whereILike('e.full_name', pattern)
          .orWhereILike('e.employee_code', pattern);
      });
    }

    return many(
      query
        .orderBy('e.full_name', 'asc')
        .limit(filters.limit)
        .offset(filters.offset),
    );
  }

  allLines(db: Db, runId: string): Promise<PayrollLineView[]> {
    return many(
      db
        .from(`${S}.hr_payroll_lines as l`)
        .join(`${S}.hr_employees as e`, 'e.id', 'l.employee_id')
        .select('l.*', 'e.employee_code', 'e.full_name as employee_full_name')
        .where('l.payroll_run_id', runId)
        .orderBy('e.full_name', 'asc'),
    );
  }

  async countLines(runId: string): Promise<number> {
    const rows: unknown = await this.knex
      .from(`${S}.hr_payroll_lines`)
      .where({ payroll_run_id: runId })
      .count('* as count');

    return Number((rows as { count: string }[])[0]?.count ?? 0);
  }

  listEmployeePayslips(
    employeeId: string,
    year: number,
  ): Promise<PayrollLineView[]> {
    return many(
      this.linesQuery()
        .join(`${S}.hr_payroll_runs as r`, 'r.id', 'l.payroll_run_id')
        .select('r.period_month')
        .where('l.employee_id', employeeId)
        .where('r.status', 'posted')
        .whereRaw('extract(year FROM r.period_month) = ?', [year])
        .orderBy('r.period_month', 'desc'),
    );
  }

  findEmployeeByUser(userId: string): Promise<{ id: string } | undefined> {
    return first(
      this.knex
        .from(`${S}.sec_users`)
        .select('employee_id as id')
        .where({ id: userId })
        .whereNotNull('employee_id'),
    );
  }

  async markDeductionsApplied(
    db: Db,
    ids: string[],
    runId: string,
  ): Promise<void> {
    if (ids.length === 0) return;

    await db('hr_salary_deductions')
      .withSchema(S)
      .whereIn('id', ids)
      .where({ status: 'pending' })
      .update({
        status: 'applied',
        payroll_run_id: runId,
        updated_at: this.knex.fn.now(),
      });
  }

  private linesQuery(): Knex.QueryBuilder {
    return this.knex
      .from(`${S}.hr_payroll_lines as l`)
      .join(`${S}.hr_employees as e`, 'e.id', 'l.employee_id')
      .select('l.*', 'e.employee_code', 'e.full_name as employee_full_name');
  }
}
