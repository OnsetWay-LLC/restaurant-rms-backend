import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';

import type {
  CreateOrgDepartmentRecord,
  DepartmentBranchRow,
  DepartmentListFilters,
  DepartmentManagerRow,
  OrgDepartment,
  OrgDepartmentView,
  UpdateOrgDepartmentRecord,
} from './departments.types';

const APP_SCHEMA = 'app';
const TABLE_NAME = 'org_departments';

@Injectable()
export class DepartmentsRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  findById(id: string): Promise<OrgDepartment | undefined> {
    return this.databaseService
      .getConnection()<OrgDepartment>(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({ id })
      .first();
  }

  async findViewById(id: string): Promise<OrgDepartmentView | undefined> {
    const row: unknown = await this.viewQuery().where('d.id', id).first();

    return row as OrgDepartmentView | undefined;
  }

  /*
   * Restaurant-wide departments (no branch) are visible to everyone
   * who can view departments; branch departments follow the scope.
   */
  async findAll(
    filters: DepartmentListFilters,
    scope: DataScope,
  ): Promise<OrgDepartmentView[]> {
    const query = this.viewQuery();

    if (filters.status === 'archived') {
      query.whereNotNull('d.archived_at');
    } else if (filters.status !== 'all') {
      query.whereNull('d.archived_at');
    }

    if (filters.branch_id) {
      const branchId = filters.branch_id;

      query.where((builder) => {
        void builder.whereNull('d.branch_id').orWhere('d.branch_id', branchId);
      });
    }

    if (filters.search) {
      query.whereILike(
        'd.name',
        `%${filters.search.replace(/[%_\\]/g, '\\$&')}%`,
      );
    }

    if (scope.all_branches) {
      if (scope.excluded_branch_ids.length > 0) {
        const excluded = scope.excluded_branch_ids;

        query.where((builder) => {
          void builder
            .whereNull('d.branch_id')
            .orWhereNotIn('d.branch_id', excluded);
        });
      }
    } else {
      const allowed = scope.branch_ids;

      query.where((builder) => {
        void builder.whereNull('d.branch_id').orWhereIn('d.branch_id', allowed);
      });
    }

    const rows: unknown = await query.orderBy('d.name', 'asc');

    return rows as OrgDepartmentView[];
  }

  findBranch(branchId: string): Promise<DepartmentBranchRow | undefined> {
    return this.databaseService
      .getConnection()<DepartmentBranchRow>('branches')
      .withSchema(APP_SCHEMA)
      .select('id', 'status')
      .where({ id: branchId })
      .first();
  }

  findManager(employeeId: string): Promise<DepartmentManagerRow | undefined> {
    return this.databaseService
      .getConnection()<DepartmentManagerRow>('hr_employees')
      .withSchema(APP_SCHEMA)
      .select('id', 'branch_id', 'employment_status')
      .where({ id: employeeId })
      .first();
  }

  async nameExists(
    name: string,
    branchId: string | null,
    parentId: string | null,
    excludeId?: string,
  ): Promise<boolean> {
    const query = this.databaseService
      .getConnection()(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .select('id')
      .whereNull('archived_at')
      .whereRaw('lower(name) = lower(?)', [name]);

    if (branchId) {
      void query.where('branch_id', branchId);
    } else {
      void query.whereNull('branch_id');
    }

    if (parentId) {
      void query.where('parent_department_id', parentId);
    } else {
      void query.whereNull('parent_department_id');
    }

    if (excludeId) {
      void query.whereNot('id', excludeId);
    }

    const row: unknown = await query.first();

    return row !== undefined;
  }

  /*
   * The department itself and every department above it.
   */
  async findAncestorIds(departmentId: string): Promise<string[]> {
    const result = await this.databaseService.getConnection().raw<{
      rows: { id: string }[];
    }>(
      `WITH RECURSIVE up AS (
         SELECT id, parent_department_id
         FROM ${APP_SCHEMA}.${TABLE_NAME}
         WHERE id = ?
         UNION
         SELECT d.id, d.parent_department_id
         FROM ${APP_SCHEMA}.${TABLE_NAME} d
         JOIN up ON d.id = up.parent_department_id
       )
       SELECT id FROM up`,
      [departmentId],
    );

    return result.rows.map((row) => row.id);
  }

  /*
   * Child departments that would no longer fit a branch change
   * (a child must be in the same branch as its parent).
   */
  async countChildrenOutsideBranch(
    departmentId: string,
    branchId: string,
  ): Promise<number> {
    const rows = await this.databaseService
      .getConnection()(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({ parent_department_id: departmentId })
      .where((builder) => {
        void builder.whereNull('branch_id').orWhereNot('branch_id', branchId);
      })
      .count<{ count: string }[]>('* as count');

    return Number(rows[0]?.count ?? 0);
  }

  async create(data: CreateOrgDepartmentRecord): Promise<OrgDepartment> {
    const [department] = await this.databaseService
      .getConnection()(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .insert(data)
      .returning<OrgDepartment[]>('*');

    if (!department) {
      throw new Error('Failed to create department.');
    }

    return department;
  }

  async update(
    id: string,
    data: UpdateOrgDepartmentRecord,
  ): Promise<OrgDepartment | undefined> {
    const [department] = await this.databaseService
      .getConnection()(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({ id })
      .update(data)
      .returning<OrgDepartment[]>('*');

    return department;
  }

  /*
   * Pending_Changes A — what still uses the department.
   */
  async countInUse(
    id: string,
  ): Promise<{ sub_departments: number; positions: number }> {
    const knex = this.databaseService.getConnection();

    const [departments, positions]: unknown[] = await Promise.all([
      knex(TABLE_NAME)
        .withSchema(APP_SCHEMA)
        .where({ parent_department_id: id })
        .whereNull('archived_at')
        .count('* as count'),
      knex('hr_positions')
        .withSchema(APP_SCHEMA)
        .where({ department_id: id })
        .whereNull('archived_at')
        .count('* as count'),
    ]);

    return {
      sub_departments: Number(
        (departments as { count: string }[])[0]?.count ?? 0,
      ),
      positions: Number((positions as { count: string }[])[0]?.count ?? 0),
    };
  }

  transaction<T>(handler: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
    return this.databaseService.getConnection().transaction(handler);
  }

  async archive(trx: Knex.Transaction, id: string): Promise<void> {
    await trx(TABLE_NAME).withSchema(APP_SCHEMA).where({ id }).update({
      archived_at: trx.fn.now(),
      updated_at: trx.fn.now(),
    });
  }

  async restore(id: string): Promise<void> {
    await this.databaseService
      .getConnection()(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({ id })
      .update({ archived_at: null, updated_at: new Date() });
  }

  private viewQuery(): Knex.QueryBuilder {
    return this.databaseService
      .getConnection()
      .from(`${APP_SCHEMA}.${TABLE_NAME} as d`)
      .leftJoin(`${APP_SCHEMA}.branches as b`, 'b.id', 'd.branch_id')
      .leftJoin(
        `${APP_SCHEMA}.${TABLE_NAME} as pd`,
        'pd.id',
        'd.parent_department_id',
      )
      .leftJoin(
        `${APP_SCHEMA}.hr_employees as m`,
        'm.id',
        'd.manager_employee_id',
      )
      .select(
        'd.*',
        'b.name as branch_name',
        'pd.name as parent_department_name',
        'm.employee_code as manager_employee_code',
        'm.full_name as manager_full_name',
      );
  }
}
