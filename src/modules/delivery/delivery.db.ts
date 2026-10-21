import type { Knex } from 'knex';

export const S = 'app';

export type Db = Knex | Knex.Transaction;

export async function first<T>(
  query: Knex.QueryBuilder,
): Promise<T | undefined> {
  const row: unknown = await query.first();

  return row as T | undefined;
}

export async function many<T>(query: Knex.QueryBuilder): Promise<T[]> {
  const rows: unknown = await query;

  return rows as T[];
}

export interface BranchRow {
  id: string;
  name: string;
  code: string;
  currency_code: string;
  latitude: string | null;
  longitude: string | null;
  sales_channels: string[];
  archived_at: Date | null;
}

export function findBranches(db: Db, ids: string[]): Promise<BranchRow[]> {
  if (ids.length === 0) return Promise.resolve([]);

  return many(
    db
      .from(`${S}.branches`)
      .select(
        'id',
        'name',
        'code',
        'currency_code',
        'latitude',
        'longitude',
        'sales_channels',
        'archived_at',
      )
      .whereIn('id', ids),
  );
}

/*
 * For routes guarded at tenant scope (no data scope is resolved there).
 */
export const TENANT_SCOPE = {
  all_branches: true,
  branch_ids: [] as string[],
  excluded_branch_ids: [] as string[],
};
