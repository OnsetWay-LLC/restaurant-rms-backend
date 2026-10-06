import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { applyBranchScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';

import type {
  CreateDocumentRecord,
  DocumentEmployeeRow,
  DocumentRowWithDays,
  ExpiringDocumentRow,
  HrEmployeeDocument,
  UpdateDocumentRecord,
} from './documents.types';

const APP_SCHEMA = 'app';
const TABLE_NAME = 'hr_employee_documents';

/*
 * days_to_expiry is computed by the database (current_date).
 */
const DAYS_SQL = '(d.expiry_date - current_date)::int as days_to_expiry';

export interface ExpiringFilters {
  within_days: number;
  include_expired: boolean;
  branch_id?: string;
  limit: number;
  offset: number;
}

@Injectable()
export class DocumentsRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  findEmployee(employeeId: string): Promise<DocumentEmployeeRow | undefined> {
    return this.databaseService
      .getConnection()<DocumentEmployeeRow>('hr_employees')
      .withSchema(APP_SCHEMA)
      .select('id', 'branch_id', 'employment_status')
      .where({ id: employeeId })
      .first();
  }

  async findById(id: string): Promise<DocumentRowWithDays | undefined> {
    const row: unknown = await this.knex()
      .from(`${APP_SCHEMA}.${TABLE_NAME} as d`)
      .select('d.*', this.knex().raw(DAYS_SQL))
      .where('d.id', id)
      .first();

    return row as DocumentRowWithDays | undefined;
  }

  async findByEmployee(
    employeeId: string,
    includeArchived: boolean,
  ): Promise<DocumentRowWithDays[]> {
    const query = this.knex()
      .from(`${APP_SCHEMA}.${TABLE_NAME} as d`)
      .select('d.*', this.knex().raw(DAYS_SQL))
      .where('d.employee_id', employeeId);

    if (!includeArchived) {
      void query.where('d.status', 'active');
    }

    const rows: unknown = await query
      .orderByRaw('d.expiry_date asc nulls last')
      .orderBy('d.created_at', 'desc');

    return rows as DocumentRowWithDays[];
  }

  async create(data: CreateDocumentRecord): Promise<HrEmployeeDocument> {
    const [row] = await this.knex()(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .insert(data)
      .returning<HrEmployeeDocument[]>('*');

    if (!row) {
      throw new Error('Failed to create document.');
    }

    return row;
  }

  async update(
    id: string,
    data: UpdateDocumentRecord,
  ): Promise<HrEmployeeDocument | undefined> {
    const [row] = await this.knex()(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({ id })
      .update(data)
      .returning<HrEmployeeDocument[]>('*');

    return row;
  }

  /*
   * Active documents of active employees expiring within N days
   * (and, optionally, already expired).
   */
  private expiringQuery(
    filters: ExpiringFilters,
    scope: DataScope,
  ): Knex.QueryBuilder {
    const query = this.knex()
      .from(`${APP_SCHEMA}.${TABLE_NAME} as d`)
      .join(`${APP_SCHEMA}.hr_employees as e`, 'e.id', 'd.employee_id')
      .where('d.status', 'active')
      .whereNot('e.employment_status', 'terminated')
      .whereNotNull('d.expiry_date')
      .whereRaw('d.expiry_date <= current_date + ?::int', [
        filters.within_days,
      ]);

    if (!filters.include_expired) {
      void query.whereRaw('d.expiry_date >= current_date');
    }

    if (filters.branch_id) {
      void query.where('e.branch_id', filters.branch_id);
    }

    applyBranchScope(query, 'e.branch_id', scope);

    return query;
  }

  async findExpiring(
    filters: ExpiringFilters,
    scope: DataScope,
  ): Promise<ExpiringDocumentRow[]> {
    const rows: unknown = await this.expiringQuery(filters, scope)
      .select(
        'd.*',
        this.knex().raw(DAYS_SQL),
        'e.employee_code',
        'e.full_name as employee_full_name',
        'e.branch_id',
      )
      .orderBy('d.expiry_date', 'asc')
      .limit(filters.limit)
      .offset(filters.offset);

    return rows as ExpiringDocumentRow[];
  }

  async countExpiring(
    filters: ExpiringFilters,
    scope: DataScope,
  ): Promise<number> {
    const rows: unknown = await this.expiringQuery(filters, scope).count(
      '* as count',
    );

    return Number((rows as { count: string }[])[0]?.count ?? 0);
  }

  private knex(): Knex {
    return this.databaseService.getConnection();
  }
}
