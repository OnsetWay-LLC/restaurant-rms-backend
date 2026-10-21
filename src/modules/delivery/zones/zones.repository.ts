import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { applyBranchScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';

import { first, many, S } from '../delivery.db';
import type { Db } from '../delivery.db';

import type { ZoneRow } from './zones.types';

@Injectable()
export class ZonesRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  get knex(): Knex {
    return this.databaseService.getConnection();
  }

  list(filters: {
    branch_id?: string;
    is_active?: boolean;
    status: 'active' | 'archived' | 'all';
    scope: DataScope;
  }): Promise<ZoneRow[]> {
    const query = this.knex
      .from(`${S}.dlv_zones`)
      .select('*')
      .orderBy([{ column: 'priority', order: 'desc' }, { column: 'name' }]);

    if (filters.status === 'archived') void query.whereNotNull('archived_at');
    else if (filters.status !== 'all') void query.whereNull('archived_at');
    if (filters.branch_id) void query.where('branch_id', filters.branch_id);
    if (filters.is_active !== undefined)
      void query.where('is_active', filters.is_active);
    applyBranchScope(query, 'branch_id', filters.scope);

    return many(query);
  }

  activeOfBranch(db: Db, branchId: string): Promise<ZoneRow[]> {
    return many(
      db
        .from(`${S}.dlv_zones`)
        .select('*')
        .where({ branch_id: branchId, is_active: true })
        .whereNull('archived_at')
        .orderBy([
          { column: 'priority', order: 'desc' },
          { column: 'created_at' },
        ]),
    );
  }

  findById(db: Db, id: string): Promise<ZoneRow | undefined> {
    return first(db.from(`${S}.dlv_zones`).select('*').where({ id }));
  }

  async insert(db: Db, data: Record<string, unknown>): Promise<string> {
    const [row] = await db('dlv_zones')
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
    await db('dlv_zones')
      .withSchema(S)
      .where({ id })
      .update({ ...data, updated_at: db.fn.now() });
  }

  /*
   * Serialises zone changes of one branch (overlap check).
   */
  async lockBranch(trx: Knex.Transaction, branchId: string): Promise<void> {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [
      `dlv_zones:${branchId}`,
    ]);
  }
}
