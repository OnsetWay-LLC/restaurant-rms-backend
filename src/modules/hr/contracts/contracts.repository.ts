import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { applyBranchScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';

import type {
  ContractEmployeeRow,
  CreateContractRecord,
  ExpiringContractRow,
  HrContract,
  HrContractRow,
} from './contracts.types';

const APP_SCHEMA = 'app';
const TABLE_NAME = 'hr_contracts';

/*
 * G1 — a renewal that starts in the future changes the employee's base salary
 * only when it starts (salary_applied_at stays empty until then). Safe to
 * call often; the payroll calls it before it reads the salaries.
 */
export async function applyDueContractSalaries(
  db: Knex | Knex.Transaction,
): Promise<void> {
  await db.raw(
    `UPDATE ${APP_SCHEMA}.hr_employees e
        SET base_salary = c.base_salary, updated_at = now()
       FROM ${APP_SCHEMA}.${TABLE_NAME} c
      WHERE c.employee_id = e.id
        AND c.status = 'active'
        AND c.salary_applied_at IS NULL
        AND c.start_date <= current_date`,
  );
  await db.raw(
    `UPDATE ${APP_SCHEMA}.${TABLE_NAME}
        SET salary_applied_at = now()
      WHERE status = 'active'
        AND salary_applied_at IS NULL
        AND start_date <= current_date`,
  );
}

export interface ExpiringContractFilters {
  within_days: number;
  branch_id?: string;
  limit: number;
  offset: number;
}

@Injectable()
export class ContractsRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  get knex(): Knex {
    return this.databaseService.getConnection();
  }

  findEmployee(
    employeeId: string,
    trx?: Knex.Transaction,
  ): Promise<ContractEmployeeRow | undefined> {
    const query = (trx ?? this.knex)<ContractEmployeeRow>('hr_employees')
      .withSchema(APP_SCHEMA)
      .select(
        'id',
        'branch_id',
        'employment_status',
        'hire_date',
        'currency_code',
      )
      .where({ id: employeeId });

    if (trx) {
      void query.forUpdate();
    }

    return query.first();
  }

  /*
   * FR-HRM-003 — a fixed-term contract whose end date passed becomes
   * expired. No scheduler yet: run before every read / write.
   */
  async expireDue(): Promise<void> {
    await applyDueContractSalaries(this.knex);
    await this.knex(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({ status: 'active' })
      .whereNotNull('end_date')
      .whereRaw('end_date < current_date')
      .update({ status: 'expired', updated_at: this.knex.fn.now() });
  }

  async findById(
    id: string,
    trx?: Knex.Transaction,
  ): Promise<HrContractRow | undefined> {
    const query = this.rowQuery(trx).where('c.id', id);

    if (trx) {
      void query.forUpdate('c');
    }

    const row: unknown = await query.first();

    return row as HrContractRow | undefined;
  }

  async findByEmployee(employeeId: string): Promise<HrContractRow[]> {
    const rows: unknown = await this.rowQuery()
      .where('c.employee_id', employeeId)
      .orderBy('c.start_date', 'desc')
      .orderBy('c.created_at', 'desc');

    return rows as HrContractRow[];
  }

  async findActiveId(
    trx: Knex.Transaction,
    employeeId: string,
  ): Promise<string | undefined> {
    const row: unknown = await trx(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .select('id')
      .where({ employee_id: employeeId, status: 'active' })
      .first();

    return (row as { id: string } | undefined)?.id;
  }

  async create(
    trx: Knex.Transaction,
    data: CreateContractRecord & { status: string },
  ): Promise<HrContract> {
    const [row] = await trx(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .insert(data)
      .returning<HrContract[]>('*');

    if (!row) {
      throw new Error('Failed to create contract.');
    }

    return row;
  }

  async update(
    trx: Knex.Transaction,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await trx(TABLE_NAME).withSchema(APP_SCHEMA).where({ id }).update(data);
  }

  /*
   * The active contract carries the salary used later by payroll.
   */
  async syncEmployeeSalary(
    trx: Knex.Transaction,
    employeeId: string,
    baseSalary: string,
    actorUserId: string,
    contractId?: string,
  ): Promise<void> {
    if (contractId) {
      await trx(TABLE_NAME)
        .withSchema(APP_SCHEMA)
        .where({ id: contractId })
        .update({ salary_applied_at: this.knex.fn.now() });
    }

    await trx('hr_employees')
      .withSchema(APP_SCHEMA)
      .where({ id: employeeId })
      .update({
        base_salary: baseSalary,
        updated_by: actorUserId,
        updated_at: this.knex.fn.now(),
      });
  }

  private expiringQuery(
    filters: ExpiringContractFilters,
    scope: DataScope,
  ): Knex.QueryBuilder {
    const query = this.knex
      .from(`${APP_SCHEMA}.${TABLE_NAME} as c`)
      .join(`${APP_SCHEMA}.hr_employees as e`, 'e.id', 'c.employee_id')
      .whereNot('e.employment_status', 'terminated')
      .whereNotNull('c.end_date')
      .whereNotExists(function () {
        void this.select(1)
          .from(`${APP_SCHEMA}.${TABLE_NAME} as n`)
          .whereRaw('n.previous_contract_id = c.id');
      })
      .where((builder) => {
        void builder
          .where((active) => {
            void active
              .where('c.status', 'active')
              .whereRaw('c.end_date <= current_date + ?::int', [
                filters.within_days,
              ]);
          })
          .orWhere((expired) => {
            void expired
              .where('c.status', 'expired')
              .whereRaw('c.end_date >= current_date - ?::int', [
                filters.within_days,
              ]);
          });
      });

    if (filters.branch_id) {
      void query.where('e.branch_id', filters.branch_id);
    }

    applyBranchScope(query, 'e.branch_id', scope);

    return query;
  }

  async findExpiring(
    filters: ExpiringContractFilters,
    scope: DataScope,
  ): Promise<ExpiringContractRow[]> {
    const rows: unknown = await this.expiringQuery(filters, scope)
      .select(
        'c.*',
        this.knex.raw('(c.end_date - current_date)::int as days_to_end'),
        this.knex.raw('null::uuid as renewed_by_contract_id'),
        'e.employee_code',
        'e.full_name as employee_full_name',
        'e.branch_id',
      )
      .orderBy('c.end_date', 'asc')
      .limit(filters.limit)
      .offset(filters.offset);

    return rows as ExpiringContractRow[];
  }

  async countExpiring(
    filters: ExpiringContractFilters,
    scope: DataScope,
  ): Promise<number> {
    const rows: unknown = await this.expiringQuery(filters, scope).count(
      '* as count',
    );

    return Number((rows as { count: string }[])[0]?.count ?? 0);
  }

  private rowQuery(trx?: Knex.Transaction): Knex.QueryBuilder {
    const knex = trx ?? this.knex;

    return knex
      .from(`${APP_SCHEMA}.${TABLE_NAME} as c`)
      .leftJoin(
        `${APP_SCHEMA}.${TABLE_NAME} as n`,
        'n.previous_contract_id',
        'c.id',
      )
      .select(
        'c.*',
        this.knex.raw('(c.end_date - current_date)::int as days_to_end'),
        'n.id as renewed_by_contract_id',
      );
  }
}
