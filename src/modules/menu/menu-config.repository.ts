import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { applyBranchScope } from '../../auth/authorization/data-scope';
import type { DataScope } from '../../auth/authorization/data-scope';
import { DatabaseService } from '../../database/database.service';

import type {
  AvailabilityWindow,
  BranchPrice,
  ChannelPrice,
  SalesChannel,
  Suspension,
  SuspensionView,
} from './menu-config.types';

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

/*
 * MNU part A-2 — prices, tax groups, availability and 86'd.
 */
@Injectable()
export class MenuConfigRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  get knex(): Knex {
    return this.databaseService.getConnection();
  }

  findBranch(
    id: string,
  ): Promise<
    { id: string; name: string; timezone_code: string | null } | undefined
  > {
    return first(
      this.knex
        .from(`${S}.branches`)
        .select('id', 'name', 'timezone_code')
        .where({ id }),
    );
  }

  /*
   * Branch local day of week (0 = Sunday) and time (HH:MM:SS).
   */
  async localNow(timezone: string): Promise<{ dow: number; time: string }> {
    const result = await this.knex.raw<{
      rows: { dow: number; time: string }[];
    }>(
      `SELECT extract(dow FROM now() AT TIME ZONE ?)::int AS dow,
              to_char(now() AT TIME ZONE ?, 'HH24:MI:SS') AS time`,
      [timezone, timezone],
    );

    return result.rows[0] ?? { dow: 0, time: '00:00:00' };
  }

  /* ------------------------------ prices -------------------------- */

  listChannelPrices(itemIds: string[]): Promise<ChannelPrice[]> {
    if (itemIds.length === 0) return Promise.resolve([]);

    return many(
      this.knex
        .from(`${S}.mnu_item_channel_prices`)
        .select('item_id', 'channel', 'price', 'updated_at')
        .whereIn('item_id', itemIds),
    );
  }

  async upsertChannelPrice(
    itemId: string,
    channel: SalesChannel,
    price: string,
    actorUserId: string,
  ): Promise<void> {
    await this.knex('mnu_item_channel_prices')
      .withSchema(S)
      .insert({ item_id: itemId, channel, price, updated_by: actorUserId })
      .onConflict(['item_id', 'channel'])
      .merge({
        price,
        updated_by: actorUserId,
        updated_at: this.knex.fn.now(),
      });
  }

  deleteChannelPrice(itemId: string, channel: SalesChannel): Promise<number> {
    return this.knex('mnu_item_channel_prices')
      .withSchema(S)
      .where({ item_id: itemId, channel })
      .delete();
  }

  listBranchPrices(
    itemIds: string[],
    branchId?: string,
  ): Promise<BranchPrice[]> {
    if (itemIds.length === 0) return Promise.resolve([]);

    const query = this.knex
      .from(`${S}.mnu_item_branch_prices as p`)
      .join(`${S}.branches as b`, 'b.id', 'p.branch_id')
      .select(
        'p.item_id',
        'p.branch_id',
        'b.name as branch_name',
        'p.channel',
        'p.price',
        'p.updated_at',
      )
      .whereIn('p.item_id', itemIds)
      .orderBy([{ column: 'b.name' }, { column: 'p.channel' }]);

    if (branchId) void query.where('p.branch_id', branchId);

    return many(query);
  }

  async upsertBranchPrice(
    itemId: string,
    branchId: string,
    channel: SalesChannel,
    price: string,
    actorUserId: string,
  ): Promise<void> {
    await this.knex('mnu_item_branch_prices')
      .withSchema(S)
      .insert({
        item_id: itemId,
        branch_id: branchId,
        channel,
        price,
        updated_by: actorUserId,
      })
      .onConflict(['item_id', 'branch_id', 'channel'])
      .merge({
        price,
        updated_by: actorUserId,
        updated_at: this.knex.fn.now(),
      });
  }

  deleteBranchPrice(
    itemId: string,
    branchId: string,
    channel: SalesChannel,
  ): Promise<number> {
    return this.knex('mnu_item_branch_prices')
      .withSchema(S)
      .where({ item_id: itemId, branch_id: branchId, channel })
      .delete();
  }

  /* ------------------------------ tax groups ---------------------- */

  listTaxGroups(
    itemIds: string[],
  ): Promise<
    { item_id: string; channel: SalesChannel; tax_group_code: string }[]
  > {
    if (itemIds.length === 0) return Promise.resolve([]);

    return many(
      this.knex
        .from(`${S}.mnu_item_tax_groups`)
        .select('item_id', 'channel', 'tax_group_code')
        .whereIn('item_id', itemIds),
    );
  }

  async upsertTaxGroup(
    itemId: string,
    channel: SalesChannel,
    code: string,
    actorUserId: string,
  ): Promise<void> {
    await this.knex('mnu_item_tax_groups')
      .withSchema(S)
      .insert({
        item_id: itemId,
        channel,
        tax_group_code: code,
        updated_by: actorUserId,
      })
      .onConflict(['item_id', 'channel'])
      .merge({
        tax_group_code: code,
        updated_by: actorUserId,
        updated_at: this.knex.fn.now(),
      });
  }

  deleteTaxGroup(itemId: string, channel: SalesChannel): Promise<number> {
    return this.knex('mnu_item_tax_groups')
      .withSchema(S)
      .where({ item_id: itemId, channel })
      .delete();
  }

  /* ------------------------------ availability -------------------- */

  listWindows(itemIds: string[]): Promise<AvailabilityWindow[]> {
    if (itemIds.length === 0) return Promise.resolve([]);

    return many(
      this.knex
        .from(`${S}.mnu_item_availability`)
        .select(
          'id',
          'item_id',
          'day_of_week',
          this.knex.raw(`to_char(start_time, 'HH24:MI') AS start_time`),
          this.knex.raw(`to_char(end_time, 'HH24:MI') AS end_time`),
          'crosses_midnight',
        )
        .whereIn('item_id', itemIds)
        .orderBy([{ column: 'day_of_week' }, { column: 'start_time' }]),
    );
  }

  async replaceWindows(
    db: Db,
    itemId: string,
    rows: Record<string, unknown>[],
  ): Promise<void> {
    await db('mnu_item_availability')
      .withSchema(S)
      .where({ item_id: itemId })
      .delete();

    if (rows.length > 0)
      await db('mnu_item_availability').withSchema(S).insert(rows);
  }

  /* ------------------------------ 86'd ---------------------------- */

  /*
   * Ends the 86'd records whose auto_reset_at passed (read-time reset;
   * no scheduler yet).
   */
  async endExpired(): Promise<void> {
    await this.knex('mnu_item_suspensions')
      .withSchema(S)
      .whereNull('ended_at')
      .whereNotNull('auto_reset_at')
      .where('auto_reset_at', '<=', this.knex.fn.now())
      .update({ ended_at: this.knex.raw('auto_reset_at'), end_reason: 'auto' });
  }

  findOpenSuspensions(
    itemIds: string[],
    branchId: string,
  ): Promise<Suspension[]> {
    if (itemIds.length === 0) return Promise.resolve([]);

    return many(
      this.knex
        .from(`${S}.mnu_item_suspensions`)
        .select('*')
        .whereIn('item_id', itemIds)
        .where({ branch_id: branchId })
        .whereNull('ended_at'),
    );
  }

  findSuspension(id: string): Promise<Suspension | undefined> {
    return first(
      this.knex.from(`${S}.mnu_item_suspensions`).select('*').where({ id }),
    );
  }

  async insertSuspension(data: Record<string, unknown>): Promise<string> {
    const [row] = await this.knex('mnu_item_suspensions')
      .withSchema(S)
      .insert(data)
      .returning<{ id: string }[]>('id');

    return row?.id ?? '';
  }

  async endSuspension(id: string, actorUserId: string): Promise<number> {
    return this.knex('mnu_item_suspensions')
      .withSchema(S)
      .where({ id })
      .whereNull('ended_at')
      .update({
        ended_at: this.knex.fn.now(),
        ended_by: actorUserId,
        end_reason: 'manual',
      });
  }

  listSuspensions(
    filters: { branch_id?: string; item_id?: string; include_ended: boolean },
    scope: DataScope,
  ): Promise<SuspensionView[]> {
    const query = this.knex
      .from(`${S}.mnu_item_suspensions as s`)
      .join(`${S}.mnu_items as i`, 'i.id', 's.item_id')
      .join(`${S}.branches as b`, 'b.id', 's.branch_id')
      .select('s.*', 'i.name as item_name', 'b.name as branch_name')
      .orderBy('s.started_at', 'desc')
      .limit(200);

    if (filters.branch_id) void query.where('s.branch_id', filters.branch_id);
    applyBranchScope(query, 's.branch_id', scope);
    if (filters.item_id) void query.where('s.item_id', filters.item_id);
    if (!filters.include_ended) void query.whereNull('s.ended_at');

    return many(query);
  }
}
