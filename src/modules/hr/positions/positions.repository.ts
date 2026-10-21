import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { applyBranchScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';

import type {
  CreateHrPositionRecord,
  HrPosition,
  OrgChartEmployeeRow,
  PositionUsage,
  UpdateHrPositionRecord,
} from './positions.types';

const APP_SCHEMA = 'app';
const TABLE_NAME = 'hr_positions';

export interface CountRow {
  count: string;
}

function archivedFilter(
  query: Knex.QueryBuilder,
  status: 'active' | 'archived' | 'all',
): void {
  if (status === 'archived') void query.whereNotNull('archived_at');
  else if (status !== 'all') void query.whereNull('archived_at');
}

@Injectable()
export class PositionsRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  findById(id: string): Promise<HrPosition | undefined> {
    return this.databaseService
      .getConnection()<HrPosition>(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({ id })
      .first();
  }

  async departmentExists(departmentId: string): Promise<boolean> {
    const row = (await this.databaseService
      .getConnection()('org_departments')
      .withSchema(APP_SCHEMA)
      .select('id')
      .where({ id: departmentId })
      .first()) as { id: string } | undefined;

    return row !== undefined;
  }

  async create(data: CreateHrPositionRecord): Promise<HrPosition> {
    const [position] = await this.databaseService
      .getConnection()(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .insert(data)
      .returning<HrPosition[]>('*');

    if (!position) {
      throw new Error('Failed to create position.');
    }

    return position;
  }

  async update(
    id: string,
    data: UpdateHrPositionRecord,
  ): Promise<HrPosition | undefined> {
    const [position] = await this.databaseService
      .getConnection()(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({ id })
      .update(data)
      .returning<HrPosition[]>('*');

    return position;
  }

  /*
   * BR-HRM-05 — the position itself and every position above it.
   * UNION (not UNION ALL) stops on a cycle instead of looping.
   */
  async findAncestorIds(positionId: string): Promise<string[]> {
    const result = await this.databaseService.getConnection().raw<{
      rows: { id: string }[];
    }>(
      `WITH RECURSIVE up AS (
         SELECT id, reports_to_position_id
         FROM ${APP_SCHEMA}.${TABLE_NAME}
         WHERE id = ?
         UNION
         SELECT p.id, p.reports_to_position_id
         FROM ${APP_SCHEMA}.${TABLE_NAME} p
         JOIN up ON p.id = up.reports_to_position_id
       )
       SELECT id FROM up`,
      [positionId],
    );

    return result.rows.map((row) => row.id);
  }

  transaction<T>(handler: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
    return this.databaseService.getConnection().transaction(handler);
  }

  async archive(
    trx: Knex.Transaction,
    id: string,
    actorUserId: string,
  ): Promise<void> {
    await trx(TABLE_NAME).withSchema(APP_SCHEMA).where({ id }).update({
      archived_at: trx.fn.now(),
      active: false,
      updated_at: trx.fn.now(),
      updated_by: actorUserId,
    });
  }

  async restore(id: string, actorUserId: string): Promise<void> {
    const knex = this.databaseService.getConnection();

    await knex(TABLE_NAME).withSchema(APP_SCHEMA).where({ id }).update({
      archived_at: null,
      active: true,
      updated_at: knex.fn.now(),
      updated_by: actorUserId,
    });
  }

  async getUsage(positionId: string): Promise<PositionUsage> {
    const knex = this.databaseService.getConnection();

    const [employees, children] = await Promise.all([
      knex('hr_employees')
        .withSchema(APP_SCHEMA)
        .where({ position_id: positionId })
        .whereNot('employment_status', 'terminated')
        .count<CountRow[]>('* as count'),
      knex(TABLE_NAME)
        .withSchema(APP_SCHEMA)
        .where({ reports_to_position_id: positionId, active: true })
        .count<CountRow[]>('* as count'),
    ]);

    return {
      active_employees: Number(employees[0]?.count ?? 0),
      active_children: Number(children[0]?.count ?? 0),
    };
  }

  async findPage(
    search: string | undefined,
    limit: number,
    offset: number,
    status: 'active' | 'archived' | 'all' = 'active',
  ): Promise<HrPosition[]> {
    const query = this.databaseService
      .getConnection()(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .select('*');

    archivedFilter(query, status);

    if (search) {
      query.whereILike('title', `%${search.replace(/[%_\\]/g, '\\$&')}%`);
    }

    return (await query
      .orderBy('title', 'asc')
      .limit(limit)
      .offset(offset)) as HrPosition[];
  }

  async count(
    search: string | undefined,
    status: 'active' | 'archived' | 'all' = 'active',
  ): Promise<number> {
    const query = this.databaseService
      .getConnection()(TABLE_NAME)
      .withSchema(APP_SCHEMA);

    archivedFilter(query, status);

    if (search) {
      query.whereILike('title', `%${search.replace(/[%_\\]/g, '\\$&')}%`);
    }

    const rows = await query.count<CountRow[]>('* as count');

    return Number(rows[0]?.count ?? 0);
  }

  async findActivePositions(): Promise<HrPosition[]> {
    return (await this.databaseService
      .getConnection()(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .select('*')
      .where({ active: true })
      .orderBy('grade_level', 'asc')
      .orderBy('title', 'asc')) as HrPosition[];
  }

  /*
   * Employees shown in the org chart: not terminated, attached to a
   * position, and inside the user's branch scope.
   */
  async findOrgChartEmployees(
    scope: DataScope,
    branchId: string | undefined,
  ): Promise<OrgChartEmployeeRow[]> {
    const query = this.databaseService
      .getConnection()('hr_employees')
      .withSchema(APP_SCHEMA)
      .select(
        'id',
        'employee_code',
        'full_name',
        'branch_id',
        'position_id',
        'employment_status',
      )
      .whereNotNull('position_id')
      .whereNot('employment_status', 'terminated');

    if (branchId) {
      query.where('branch_id', branchId);
    }

    applyBranchScope(query, 'branch_id', scope);

    return (await query.orderBy('full_name', 'asc')) as OrgChartEmployeeRow[];
  }
}
