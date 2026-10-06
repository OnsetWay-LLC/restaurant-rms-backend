import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { applyBranchScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';

import type {
  BranchLookupRow,
  CreateHrEmployeeRecord,
  EmployeeLinkedUser,
  EmployeeUserRow,
  HrEmployee,
  HrEmployeeListFilters,
  HrEmployeeListItem,
  UpdateHrEmployeeRecord,
} from './employees.types';

const APP_SCHEMA = 'app';
const TABLE_NAME = 'hr_employees';

export interface CountRow {
  count: string;
}

interface SeqRow {
  seq: string;
}

function escapeLike(value: string): string {
  return value.replace(/[%_\\]/g, '\\$&');
}

@Injectable()
export class EmployeesRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  findById(id: string): Promise<HrEmployee | undefined> {
    return this.databaseService
      .getConnection()<HrEmployee>(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({ id })
      .first();
  }

  findBranch(branchId: string): Promise<BranchLookupRow | undefined> {
    return this.databaseService
      .getConnection()<BranchLookupRow>('branches')
      .withSchema(APP_SCHEMA)
      .select('id', 'currency_code', 'status')
      .where({ id: branchId })
      .first();
  }

  async activePositionExists(positionId: string): Promise<boolean> {
    const row = (await this.databaseService
      .getConnection()('hr_positions')
      .withSchema(APP_SCHEMA)
      .select('id')
      .where({ id: positionId, active: true })
      .first()) as { id: string } | undefined;

    return row !== undefined;
  }

  async nationalIdExists(
    nationalId: string,
    excludeId?: string,
  ): Promise<boolean> {
    const query = this.databaseService
      .getConnection()(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .select('id')
      .where({ national_id: nationalId });

    if (excludeId) {
      query.whereNot('id', excludeId);
    }

    const row = (await query.first()) as { id: string } | undefined;

    return row !== undefined;
  }

  /*
   * FR-HRM-001 — employee_code: EMP-00001, EMP-00002, ...
   */
  async create(data: CreateHrEmployeeRecord): Promise<HrEmployee> {
    const knex = this.databaseService.getConnection();

    return knex.transaction(async (trx: Knex.Transaction) => {
      const result = await trx.raw<{ rows: SeqRow[] }>(
        "SELECT nextval('app.hr_employee_code_seq') AS seq",
      );

      const seq = Number(result.rows[0]?.seq ?? 0);
      const employeeCode = `EMP-${String(seq).padStart(5, '0')}`;

      const [employee] = await trx(TABLE_NAME)
        .withSchema(APP_SCHEMA)
        .insert({ ...data, employee_code: employeeCode })
        .returning<HrEmployee[]>('*');

      if (!employee) {
        throw new Error('Failed to create employee.');
      }

      return employee;
    });
  }

  async update(
    id: string,
    data: UpdateHrEmployeeRecord,
  ): Promise<HrEmployee | undefined> {
    const [employee] = await this.databaseService
      .getConnection()(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({ id })
      .update(data)
      .returning<HrEmployee[]>('*');

    return employee;
  }

  findUser(userId: string): Promise<EmployeeUserRow | undefined> {
    return this.databaseService
      .getConnection()<EmployeeUserRow>('sec_users')
      .withSchema(APP_SCHEMA)
      .select('id', 'username', 'email', 'full_name', 'status', 'employee_id')
      .where({ id: userId })
      .first();
  }

  async findLinkedUser(
    employeeId: string,
  ): Promise<EmployeeLinkedUser | undefined> {
    const row: unknown = await this.databaseService
      .getConnection()('sec_users')
      .withSchema(APP_SCHEMA)
      .select('id', 'username', 'email', 'full_name', 'status')
      .where({ employee_id: employeeId })
      .first();

    return row as EmployeeLinkedUser | undefined;
  }

  /*
   * One user per employee: clear the old link, then set the new one.
   */
  async linkUser(employeeId: string, userId: string | null): Promise<void> {
    await this.databaseService
      .getConnection()
      .transaction(async (trx: Knex.Transaction) => {
        await trx('sec_users')
          .withSchema(APP_SCHEMA)
          .where({ employee_id: employeeId })
          .update({ employee_id: null });

        if (userId) {
          await trx('sec_users')
            .withSchema(APP_SCHEMA)
            .where({ id: userId })
            .update({ employee_id: employeeId });
        }
      });
  }

  private listQuery(
    filters: HrEmployeeListFilters,
    scope: DataScope,
  ): Knex.QueryBuilder {
    const query = this.databaseService
      .getConnection()
      .from(`${APP_SCHEMA}.${TABLE_NAME} as e`)
      .leftJoin(`${APP_SCHEMA}.hr_positions as p`, 'p.id', 'e.position_id');

    if (filters.branch_id) {
      query.where('e.branch_id', filters.branch_id);
    }

    if (filters.employment_status) {
      query.where('e.employment_status', filters.employment_status);
    }

    if (filters.position_id) {
      query.where('e.position_id', filters.position_id);
    }

    if (filters.search) {
      const pattern = `%${escapeLike(filters.search)}%`;

      query.where((builder) => {
        void builder
          .whereILike('e.full_name', pattern)
          .orWhereILike('e.employee_code', pattern)
          .orWhereILike('e.national_id', pattern);
      });
    }

    /*
     * FR-SEC-004 — only employees of the user's branches.
     */
    applyBranchScope(query, 'e.branch_id', scope);

    return query;
  }

  async findPage(
    filters: HrEmployeeListFilters,
    scope: DataScope,
  ): Promise<HrEmployeeListItem[]> {
    return (await this.listQuery(filters, scope)
      .select(
        'e.id',
        'e.employee_code',
        'e.full_name',
        'e.branch_id',
        'e.position_id',
        'p.title as position_title',
        'e.employment_status',
        'e.hire_date',
      )
      .orderBy('e.full_name', 'asc')
      .limit(filters.limit)
      .offset(filters.offset)) as HrEmployeeListItem[];
  }

  async count(
    filters: HrEmployeeListFilters,
    scope: DataScope,
  ): Promise<number> {
    const rows = await this.listQuery(filters, scope).count<CountRow[]>(
      '* as count',
    );

    return Number(rows[0]?.count ?? 0);
  }
}
