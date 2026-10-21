import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { applyBranchScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';

import { first, many, S } from '../delivery.db';
import type { Db } from '../delivery.db';

import type { DriverRow, DriverShift } from './drivers.types';

export interface DriverFilters {
  branch_id?: string;
  availability_status?: string;
  status: 'active' | 'archived' | 'all';
  license_expired?: boolean;
  search?: string;
  scope: DataScope;
  limit: number;
  offset: number;
}

@Injectable()
export class DriversRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  get knex(): Knex {
    return this.databaseService.getConnection();
  }

  private filtered(filters: DriverFilters): Knex.QueryBuilder {
    const query = this.knex.from(`${S}.dlv_drivers as d`);

    if (filters.status === 'archived') void query.whereNotNull('d.archived_at');
    else if (filters.status !== 'all') void query.whereNull('d.archived_at');

    if (filters.availability_status)
      void query.where('d.availability_status', filters.availability_status);

    if (filters.license_expired !== undefined) {
      void query.whereRaw(
        filters.license_expired
          ? 'd.license_expiry IS NOT NULL AND d.license_expiry < CURRENT_DATE'
          : '(d.license_expiry IS NULL OR d.license_expiry >= CURRENT_DATE)',
      );
    }

    if (filters.search) {
      const term = `%${filters.search.replace(/[%_\\]/g, '\\$&')}%`;

      void query.where((builder) => {
        void builder
          .whereILike('d.name', term)
          .orWhereILike('d.phone', term)
          .orWhereILike('d.vehicle_plate', term);
      });
    }

    /*
     * A driver is visible when one of his branches is (tenant: all).
     */
    const branches = this.knex
      .from(`${S}.dlv_driver_branches as db`)
      .select(this.knex.raw('1'))
      .whereRaw('db.driver_id = d.id');

    if (filters.branch_id)
      void branches.where('db.branch_id', filters.branch_id);
    applyBranchScope(branches, 'db.branch_id', filters.scope);

    if (filters.branch_id || !filters.scope.all_branches) {
      void query.whereExists(branches);
    }

    return query;
  }

  list(filters: DriverFilters): Promise<DriverRow[]> {
    return many(
      this.filtered(filters)
        .select('d.*')
        .orderBy('d.name')
        .limit(filters.limit)
        .offset(filters.offset),
    );
  }

  async count(filters: DriverFilters): Promise<number> {
    const row = await first<{ n: number }>(
      this.filtered(filters).select(this.knex.raw('count(*)::int AS n')),
    );

    return row?.n ?? 0;
  }

  findById(db: Db, id: string): Promise<DriverRow | undefined> {
    return first(db.from(`${S}.dlv_drivers`).select('*').where({ id }));
  }

  lock(trx: Knex.Transaction, id: string): Promise<DriverRow | undefined> {
    return first(
      trx.from(`${S}.dlv_drivers`).select('*').where({ id }).forUpdate(),
    );
  }

  async insert(db: Db, data: Record<string, unknown>): Promise<string> {
    const [row] = await db('dlv_drivers')
      .withSchema(S)
      .insert(data)
      .returning<{ id: string }[]>('id');

    return row.id;
  }

  async update(
    db: Db,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await db('dlv_drivers')
      .withSchema(S)
      .where({ id })
      .update({ ...data, updated_at: db.fn.now() });
  }

  async replaceBranches(
    db: Db,
    id: string,
    branchIds: string[],
  ): Promise<void> {
    await db('dlv_driver_branches')
      .withSchema(S)
      .where({ driver_id: id })
      .delete();
    await db('dlv_driver_branches')
      .withSchema(S)
      .insert(
        branchIds.map((branchId) => ({ driver_id: id, branch_id: branchId })),
      );
  }

  branchesOf(
    ids: string[],
  ): Promise<{ driver_id: string; id: string; name: string }[]> {
    if (ids.length === 0) return Promise.resolve([]);

    return many(
      this.knex
        .from(`${S}.dlv_driver_branches as db`)
        .join(`${S}.branches as b`, 'b.id', 'db.branch_id')
        .select('db.driver_id', 'b.id', 'b.name')
        .whereIn('db.driver_id', ids)
        .orderBy('b.name'),
    );
  }

  employees(ids: string[]): Promise<
    {
      id: string;
      employee_code: string;
      full_name: string;
      employment_status: string;
    }[]
  > {
    if (ids.length === 0) return Promise.resolve([]);

    return many(
      this.knex
        .from(`${S}.hr_employees`)
        .select('id', 'employee_code', 'full_name', 'employment_status')
        .whereIn('id', ids),
    );
  }

  openShifts(ids: string[], db?: Db): Promise<DriverShift[]> {
    if (ids.length === 0) return Promise.resolve([]);

    return many(
      (db ?? this.knex)
        .from(`${S}.dlv_driver_shifts as s`)
        .join(`${S}.branches as b`, 'b.id', 's.branch_id')
        .select('s.*', 'b.name as branch_name')
        .whereIn('s.driver_id', ids)
        .where('s.status', 'open'),
    );
  }

  listShifts(
    driverId: string,
    from?: string,
    to?: string,
  ): Promise<DriverShift[]> {
    const query = this.knex
      .from(`${S}.dlv_driver_shifts as s`)
      .join(`${S}.branches as b`, 'b.id', 's.branch_id')
      .select('s.*', 'b.name as branch_name')
      .where('s.driver_id', driverId)
      .orderBy('s.started_at', 'desc')
      .limit(200);

    if (from) void query.where('s.started_at', '>=', from);
    if (to) void query.whereRaw('s.started_at < (?::date + 1)', [to]);

    return many(query);
  }

  findShift(
    db: Db,
    driverId: string,
    shiftId: string,
  ): Promise<DriverShift | undefined> {
    return first(
      db
        .from(`${S}.dlv_driver_shifts`)
        .select('*')
        .where({ id: shiftId, driver_id: driverId }),
    );
  }

  async insertShift(db: Db, data: Record<string, unknown>): Promise<string> {
    const [row] = await db('dlv_driver_shifts')
      .withSchema(S)
      .insert(data)
      .returning<{ id: string }[]>('id');

    return row.id;
  }

  async closeShift(
    db: Db,
    shiftId: string,
    actorUserId: string,
    notes: string | null,
  ): Promise<void> {
    await db('dlv_driver_shifts')
      .withSchema(S)
      .where({ id: shiftId })
      .update({
        status: 'closed',
        ended_at: db.fn.now(),
        ended_by: actorUserId,
        ...(notes ? { notes } : {}),
      });
  }

  async hasShifts(db: Db, driverId: string): Promise<boolean> {
    const row = await first<{ id: string }>(
      db
        .from(`${S}.dlv_driver_shifts`)
        .select('id')
        .where({ driver_id: driverId }),
    );

    return row !== undefined;
  }

  async delete(db: Db, id: string): Promise<void> {
    await db('dlv_drivers').withSchema(S).where({ id }).delete();
  }
}
