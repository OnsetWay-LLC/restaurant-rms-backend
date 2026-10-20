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

/*
 * Items and combos share the price / tax / schedule logic (frontend
 * issue 2.15); each has its own tables. `item_id` in the rows below is
 * the id of the item or of the combo.
 */
export type PricedKind = 'item' | 'combo';

const TABLES: Record<
  PricedKind,
  {
    key: string;
    channel: string;
    branch: string;
    currency: string;
    tax: string;
    windows: string;
  }
> = {
  item: {
    key: 'item_id',
    channel: 'mnu_item_channel_prices',
    branch: 'mnu_item_branch_prices',
    currency: 'mnu_item_currency_prices',
    tax: 'mnu_item_tax_groups',
    windows: 'mnu_item_availability',
  },
  combo: {
    key: 'combo_id',
    channel: 'mnu_combo_channel_prices',
    branch: 'mnu_combo_branch_prices',
    currency: 'mnu_combo_currency_prices',
    tax: 'mnu_combo_tax_groups',
    windows: 'mnu_combo_availability',
  },
};

/*
 * Sale schedules: items, combos and (2.7) categories.
 */
export type ScheduleKind = PricedKind | 'category';

const WINDOW_TABLES: Record<ScheduleKind, { key: string; windows: string }> = {
  item: { key: 'item_id', windows: 'mnu_item_availability' },
  combo: { key: 'combo_id', windows: 'mnu_combo_availability' },
  category: { key: 'category_id', windows: 'mnu_category_availability' },
};

export interface MenuBranchRow {
  id: string;
  name: string;
  timezone_code: string | null;
  currency_code: string;
  sales_channels: string[];
}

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

  findBranch(id: string): Promise<MenuBranchRow | undefined> {
    return first(
      this.knex
        .from(`${S}.branches`)
        .select(
          'id',
          'name',
          'timezone_code',
          'currency_code',
          'sales_channels',
        )
        .where({ id }),
    );
  }

  /* ------------------------------ currency prices ----------------- */

  async listCurrencyPrices(
    ids: string[],
    kind: PricedKind = 'item',
    db?: Db,
  ): Promise<{ item_id: string; currency_code: string; price: string }[]> {
    if (ids.length === 0) return [];

    const table = TABLES[kind];

    return many(
      (db ?? this.knex)
        .from(`${S}.${table.currency}`)
        .select(`${table.key} as item_id`, 'currency_code', 'price')
        .whereIn(table.key, ids),
    );
  }

  async currencyPriceMap(
    id: string,
    kind: PricedKind = 'item',
    db?: Db,
  ): Promise<Record<string, string>> {
    const rows = await this.listCurrencyPrices([id], kind, db);

    return Object.fromEntries(
      rows.map((row) => [row.currency_code, row.price]),
    );
  }

  /*
   * Replaces the stored currency prices with `prices`.
   */
  async saveCurrencyPrices(
    db: Db,
    id: string,
    prices: Record<string, string>,
    actorUserId: string,
    kind: PricedKind = 'item',
  ): Promise<void> {
    const table = TABLES[kind];

    await db(table.currency).withSchema(S).where(table.key, id).delete();

    const rows = Object.entries(prices).map(([currency, price]) => ({
      [table.key]: id,
      currency_code: currency,
      price,
      updated_by: actorUserId,
    }));

    if (rows.length > 0) await db(table.currency).withSchema(S).insert(rows);
  }

  /*
   * 0.2 — active, fixed-price items / combos without a price in a
   * currency used by the branches.
   */
  async listMissingCurrencyPrices(
    kind: PricedKind,
    currencies: string[],
  ): Promise<
    { id: string; name: string; names: object; currency_code: string }[]
  > {
    if (currencies.length === 0) return [];

    const table = TABLES[kind];
    const owner = kind === 'item' ? 'mnu_items' : 'mnu_combos';
    const result: unknown = await this.knex.raw(
      `SELECT o.id, o.name, o.names, c.code AS currency_code
       FROM ${S}.${owner} o
       CROSS JOIN unnest(?::text[]) AS c(code)
       WHERE o.status = 'active'
         ${kind === 'item' ? 'AND o.is_open_price = false' : ''}
         AND NOT EXISTS (
           SELECT 1 FROM ${S}.${table.currency} p
           WHERE p.${table.key} = o.id AND p.currency_code = c.code
         )
       ORDER BY o.name, c.code`,
      [currencies],
    );

    return (
      result as {
        rows: {
          id: string;
          name: string;
          names: object;
          currency_code: string;
        }[];
      }
    ).rows;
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

  listChannelPrices(
    itemIds: string[],
    kind: PricedKind = 'item',
  ): Promise<ChannelPrice[]> {
    if (itemIds.length === 0) return Promise.resolve([]);

    const table = TABLES[kind];

    return many(
      this.knex
        .from(`${S}.${table.channel}`)
        .select(`${table.key} as item_id`, 'channel', 'price', 'updated_at')
        .whereIn(table.key, itemIds),
    );
  }

  async upsertChannelPrice(
    itemId: string,
    channel: SalesChannel,
    price: string,
    actorUserId: string,
    kind: PricedKind = 'item',
  ): Promise<void> {
    const table = TABLES[kind];

    await this.knex(table.channel)
      .withSchema(S)
      .insert({ [table.key]: itemId, channel, price, updated_by: actorUserId })
      .onConflict([table.key, 'channel'])
      .merge({
        price,
        updated_by: actorUserId,
        updated_at: this.knex.fn.now(),
      });
  }

  deleteChannelPrice(
    itemId: string,
    channel: SalesChannel,
    kind: PricedKind = 'item',
  ): Promise<number> {
    const table = TABLES[kind];

    return this.knex(table.channel)
      .withSchema(S)
      .where({ [table.key]: itemId, channel })
      .delete();
  }

  listBranchPrices(
    itemIds: string[],
    branchId?: string,
    kind: PricedKind = 'item',
  ): Promise<BranchPrice[]> {
    if (itemIds.length === 0) return Promise.resolve([]);

    const table = TABLES[kind];
    const query = this.knex
      .from(`${S}.${table.branch} as p`)
      .join(`${S}.branches as b`, 'b.id', 'p.branch_id')
      .select(
        `p.${table.key} as item_id`,
        'p.branch_id',
        'b.name as branch_name',
        'b.currency_code',
        'p.channel',
        'p.price',
        'p.updated_at',
      )
      .whereIn(`p.${table.key}`, itemIds)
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
    kind: PricedKind = 'item',
  ): Promise<void> {
    const table = TABLES[kind];

    await this.knex(table.branch)
      .withSchema(S)
      .insert({
        [table.key]: itemId,
        branch_id: branchId,
        channel,
        price,
        updated_by: actorUserId,
      })
      .onConflict([table.key, 'branch_id', 'channel'])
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
    kind: PricedKind = 'item',
  ): Promise<number> {
    const table = TABLES[kind];

    return this.knex(table.branch)
      .withSchema(S)
      .where({ [table.key]: itemId, branch_id: branchId, channel })
      .delete();
  }

  /* ------------------------------ tax groups ---------------------- */

  listTaxGroups(
    itemIds: string[],
    kind: PricedKind = 'item',
  ): Promise<
    { item_id: string; channel: SalesChannel; tax_group_code: string }[]
  > {
    if (itemIds.length === 0) return Promise.resolve([]);

    const table = TABLES[kind];

    return many(
      this.knex
        .from(`${S}.${table.tax}`)
        .select(`${table.key} as item_id`, 'channel', 'tax_group_code')
        .whereIn(table.key, itemIds),
    );
  }

  async upsertTaxGroup(
    itemId: string,
    channel: SalesChannel,
    code: string,
    actorUserId: string,
    kind: PricedKind = 'item',
  ): Promise<void> {
    const table = TABLES[kind];

    await this.knex(table.tax)
      .withSchema(S)
      .insert({
        [table.key]: itemId,
        channel,
        tax_group_code: code,
        updated_by: actorUserId,
      })
      .onConflict([table.key, 'channel'])
      .merge({
        tax_group_code: code,
        updated_by: actorUserId,
        updated_at: this.knex.fn.now(),
      });
  }

  deleteTaxGroup(
    itemId: string,
    channel: SalesChannel,
    kind: PricedKind = 'item',
  ): Promise<number> {
    const table = TABLES[kind];

    return this.knex(table.tax)
      .withSchema(S)
      .where({ [table.key]: itemId, channel })
      .delete();
  }

  /* ------------------------------ availability -------------------- */

  /*
   * branchId undefined = every window (general + branch ones);
   * null = the general schedule only; a uuid = that branch only.
   */
  listWindows(
    itemIds: string[],
    kind: ScheduleKind = 'item',
    branchId?: string | null,
  ): Promise<AvailabilityWindow[]> {
    if (itemIds.length === 0) return Promise.resolve([]);

    const table = WINDOW_TABLES[kind];
    const query = this.knex
      .from(`${S}.${table.windows}`)
      .select(
        'id',
        `${table.key} as item_id`,
        'branch_id',
        'day_of_week',
        this.knex.raw(`to_char(start_time, 'HH24:MI') AS start_time`),
        this.knex.raw(`to_char(end_time, 'HH24:MI') AS end_time`),
        'crosses_midnight',
      )
      .whereIn(table.key, itemIds)
      .orderBy([{ column: 'day_of_week' }, { column: 'start_time' }]);

    if (branchId === null) void query.whereNull('branch_id');
    else if (branchId) void query.where('branch_id', branchId);

    return many(query);
  }

  /*
   * rows: { day_of_week, start_time, end_time, crosses_midnight }.
   */
  async replaceWindows(
    db: Db,
    itemId: string,
    rows: Record<string, unknown>[],
    kind: ScheduleKind = 'item',
    branchId: string | null = null,
  ): Promise<void> {
    const table = WINDOW_TABLES[kind];
    const remove = db(table.windows)
      .withSchema(S)
      .where({ [table.key]: itemId });

    if (branchId) void remove.where('branch_id', branchId);
    else void remove.whereNull('branch_id');

    await remove.delete();

    if (rows.length > 0) {
      await db(table.windows)
        .withSchema(S)
        .insert(
          rows.map((row) => ({
            ...row,
            [table.key]: itemId,
            branch_id: branchId,
          })),
        );
    }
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
      .select(
        's.*',
        'i.name as item_name',
        'i.names as item_names',
        'b.name as branch_name',
      )
      .orderBy('s.started_at', 'desc')
      .limit(200);

    if (filters.branch_id) void query.where('s.branch_id', filters.branch_id);
    applyBranchScope(query, 's.branch_id', scope);
    if (filters.item_id) void query.where('s.item_id', filters.item_id);
    if (!filters.include_ended) void query.whereNull('s.ended_at');

    return many(query);
  }
}
