import { Injectable } from '@nestjs/common';

import { applyBranchScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';

import type {
  CreateHrPositionRecord,
  HrPosition,
  OrgChartEmployeeRow,
} from './positions.types';

const APP_SCHEMA = 'app';
const TABLE_NAME = 'hr_positions';

export interface CountRow {
  count: string;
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

  async findPage(
    search: string | undefined,
    limit: number,
    offset: number,
  ): Promise<HrPosition[]> {
    const query = this.databaseService
      .getConnection()(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .select('*');

    if (search) {
      query.whereILike('title', `%${search.replace(/[%_\\]/g, '\\$&')}%`);
    }

    return (await query
      .orderBy('title', 'asc')
      .limit(limit)
      .offset(offset)) as HrPosition[];
  }

  async count(search: string | undefined): Promise<number> {
    const query = this.databaseService
      .getConnection()(TABLE_NAME)
      .withSchema(APP_SCHEMA);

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
