import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { applyBranchScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';

import type {
  AdvanceRequest,
  AdvanceRequestView,
  AdvanceStatus,
  AdvEmployeeRow,
  DueInstallment,
  RepaymentLine,
  RepaymentTransaction,
} from './advances.types';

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
export class AdvancesRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  get knex(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ employees ----------------------- */

  findEmployee(id: string): Promise<AdvEmployeeRow | undefined> {
    return first(
      this.knex
        .from(`${S}.hr_employees`)
        .select(
          'id',
          'employee_code',
          'full_name',
          'branch_id',
          'employment_status',
        )
        .where({ id }),
    );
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

  /* ------------------------------ requests ------------------------ */

  async nextRequestNumber(db: Db): Promise<string> {
    const result = await db.raw<{ rows: { n: string }[] }>(
      `SELECT nextval('${S}.adv_request_number_seq')::text AS n`,
    );

    return `ADV-${(result.rows[0]?.n ?? '0').padStart(6, '0')}`;
  }

  async insertRequest(db: Db, data: Record<string, unknown>): Promise<string> {
    const [row] = await db('adv_advance_requests')
      .withSchema(S)
      .insert(data)
      .returning<{ id: string }[]>('id');

    return row?.id ?? '';
  }

  findRequest(db: Db, id: string): Promise<AdvanceRequest | undefined> {
    const query = db
      .from(`${S}.adv_advance_requests`)
      .select('*')
      .where({ id });

    if (db !== this.knex) void query.forUpdate();

    return first(query);
  }

  findView(id: string): Promise<AdvanceRequestView | undefined> {
    return first(this.viewQuery().where('a.id', id));
  }

  async updateRequest(
    db: Db,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await db('adv_advance_requests')
      .withSchema(S)
      .where({ id })
      .update({ ...data, updated_at: this.knex.fn.now() });
  }

  async listRequests(
    filters: {
      branch_id?: string;
      employee_id?: string;
      status?: AdvanceStatus;
      limit: number;
      offset: number;
    },
    scope: DataScope | null,
  ): Promise<{ items: AdvanceRequestView[]; total: number }> {
    const apply = (query: Knex.QueryBuilder) => {
      if (filters.branch_id) void query.where('a.branch_id', filters.branch_id);
      if (filters.employee_id)
        void query.where('a.employee_id', filters.employee_id);
      if (filters.status) void query.where('a.status', filters.status);
      if (scope) applyBranchScope(query, 'a.branch_id', scope);
    };

    const itemsQuery = this.viewQuery()
      .orderBy('a.created_at', 'desc')
      .limit(filters.limit)
      .offset(filters.offset);
    apply(itemsQuery);

    const countQuery = this.knex
      .from(`${S}.adv_advance_requests as a`)
      .count<{ count: string }[]>('a.id as count');
    apply(countQuery);

    const items = await many<AdvanceRequestView>(itemsQuery);
    const counted: unknown = await countQuery;

    return {
      items,
      total: Number((counted as { count: string }[])[0]?.count ?? 0),
    };
  }

  /* ------------------------------ schedule ------------------------ */

  async insertLines(db: Db, rows: Record<string, unknown>[]): Promise<void> {
    if (rows.length === 0) return;

    await db('adv_repayment_lines').withSchema(S).insert(rows);
  }

  listLines(db: Db, advanceId: string): Promise<RepaymentLine[]> {
    return many(
      db
        .from(`${S}.adv_repayment_lines`)
        .select('*')
        .where({ advance_id: advanceId })
        .orderBy('installment_number'),
    );
  }

  /*
   * Open lines, oldest first (for cash repayments).
   */
  listOpenLines(db: Db, advanceId: string): Promise<RepaymentLine[]> {
    const query = db
      .from(`${S}.adv_repayment_lines`)
      .select('*')
      .where({ advance_id: advanceId, status: 'upcoming' })
      .orderBy('installment_number');

    if (db !== this.knex) void query.forUpdate();

    return many(query);
  }

  findLine(db: Db, id: string): Promise<RepaymentLine | undefined> {
    const query = db.from(`${S}.adv_repayment_lines`).select('*').where({ id });

    if (db !== this.knex) void query.forUpdate();

    return first(query);
  }

  async updateLine(
    db: Db,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await db('adv_repayment_lines')
      .withSchema(S)
      .where({ id })
      .update({ ...data, updated_at: this.knex.fn.now() });
  }

  async cancelOpenLines(db: Db, advanceId: string): Promise<void> {
    await db('adv_repayment_lines')
      .withSchema(S)
      .where({ advance_id: advanceId, status: 'upcoming' })
      .update({ status: 'cancelled', updated_at: this.knex.fn.now() });
  }

  /*
   * FR-ADV-013 — installments due up to the payroll month (earlier
   * shortfalls included), disbursed advances only, oldest first.
   */
  listDueInstallments(db: Db, monthStart: string): Promise<DueInstallment[]> {
    return many(
      db
        .from(`${S}.adv_repayment_lines as l`)
        .join(`${S}.adv_advance_requests as a`, 'a.id', 'l.advance_id')
        .select(
          'l.id as line_id',
          'l.advance_id',
          'a.request_number',
          'l.employee_id',
          'l.installment_number',
          'l.due_month',
          db.raw('(l.expected_amount - l.paid_amount)::text AS outstanding'),
          'a.percent_of_salary',
          'a.percentage_base',
          'a.remaining_balance as advance_remaining',
        )
        .where('l.status', 'upcoming')
        .where('l.due_month', '<=', monthStart)
        .where('a.status', 'disbursed')
        .orderBy([
          { column: 'a.created_at', order: 'asc' },
          { column: 'l.installment_number', order: 'asc' },
        ]),
    );
  }

  /* ------------------------------ transactions -------------------- */

  async insertTransaction(
    db: Db,
    data: Record<string, unknown>,
  ): Promise<string> {
    const [row] = await db('adv_repayment_transactions')
      .withSchema(S)
      .insert(data)
      .returning<{ id: string }[]>('id');

    return row?.id ?? '';
  }

  async updateTransaction(
    db: Db,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await db('adv_repayment_transactions')
      .withSchema(S)
      .where({ id })
      .update(data);
  }

  findTransactionByKey(key: string): Promise<RepaymentTransaction | undefined> {
    return first(
      this.knex
        .from(`${S}.adv_repayment_transactions`)
        .select('*')
        .where({ idempotency_key: key }),
    );
  }

  listTransactions(db: Db, advanceId: string): Promise<RepaymentTransaction[]> {
    return many(
      db
        .from(`${S}.adv_repayment_transactions`)
        .select('*')
        .where({ advance_id: advanceId })
        .orderBy('created_at'),
    );
  }

  /* ------------------------------ helpers ------------------------- */

  private viewQuery(): Knex.QueryBuilder {
    return this.knex
      .from(`${S}.adv_advance_requests as a`)
      .join(`${S}.hr_employees as e`, 'e.id', 'a.employee_id')
      .select('a.*', 'e.employee_code', 'e.full_name as employee_full_name');
  }
}
