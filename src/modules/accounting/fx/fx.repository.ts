import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';

import type { ExchangeRate, FxSource } from './fx.types';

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

export interface FxSettingsRow {
  fx_auto_fetch: boolean;
  fx_fetch_interval_hours: number;
  fx_max_stale_days: number;
  fx_last_fetch_at: Date | null;
  fx_last_fetch_date: string | null;
  fx_last_fetch_status: 'ok' | 'failed' | null;
  fx_last_fetch_error: string | null;
}

@Injectable()
export class FxRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  get knex(): Knex {
    return this.databaseService.getConnection();
  }

  private rateQuery(db: Db): Knex.QueryBuilder {
    return db
      .from(`${S}.org_exchange_rates`)
      .select(
        'id',
        'from_currency_code',
        'to_currency_code',
        'rate',
        db.raw(`to_char(rate_date, 'YYYY-MM-DD') AS rate_date`),
        'source',
        'fetched_at',
        'created_by',
        'created_at',
        'updated_by',
        'updated_at',
      );
  }

  async list(filters: {
    currency_code?: string;
    date_from?: string;
    date_to?: string;
    source?: FxSource;
    limit: number;
    offset: number;
  }): Promise<{ items: ExchangeRate[]; total: number }> {
    const apply = (query: Knex.QueryBuilder) => {
      if (filters.currency_code) {
        const code = filters.currency_code;

        void query.where((builder) => {
          void builder
            .where('from_currency_code', code)
            .orWhere('to_currency_code', code);
        });
      }
      if (filters.date_from)
        void query.where('rate_date', '>=', filters.date_from);
      if (filters.date_to) void query.where('rate_date', '<=', filters.date_to);
      if (filters.source) void query.where('source', filters.source);
    };
    const count = this.knex.from(`${S}.org_exchange_rates`).count('* as total');

    apply(count);

    const items = this.rateQuery(this.knex)
      .orderBy([
        { column: 'rate_date', order: 'desc' },
        { column: 'from_currency_code' },
        { column: 'to_currency_code' },
      ])
      .limit(filters.limit)
      .offset(filters.offset);

    apply(items);

    const row = await first<{ total: string }>(count);

    return {
      items: await many<ExchangeRate>(items),
      total: Number(row?.total ?? 0),
    };
  }

  find(db: Db, id: string): Promise<ExchangeRate | undefined> {
    return first(this.rateQuery(db).where({ id }));
  }

  findDay(
    db: Db,
    from: string,
    to: string,
    date: string,
  ): Promise<ExchangeRate | undefined> {
    return first(
      this.rateQuery(db).where({
        from_currency_code: from,
        to_currency_code: to,
        rate_date: date,
      }),
    );
  }

  /*
   * The latest rate on or before the date, either direction.
   */
  latest(
    db: Db,
    a: string,
    b: string,
    date: string,
  ): Promise<ExchangeRate | undefined> {
    return first(
      this.rateQuery(db)
        .where((builder) => {
          void builder
            .where({ from_currency_code: a, to_currency_code: b })
            .orWhere({ from_currency_code: b, to_currency_code: a });
        })
        .where('rate_date', '<=', date)
        .orderBy([
          { column: 'rate_date', order: 'desc' },
          /* a manual rate wins on the same day */
          { column: 'source', order: 'desc' },
        ]),
    );
  }

  async insert(db: Db, data: Record<string, unknown>): Promise<string> {
    const [row] = await db('org_exchange_rates')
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
    await db('org_exchange_rates')
      .withSchema(S)
      .where({ id })
      .update({ ...data, updated_at: db.fn.now() });
  }

  async remove(db: Db, id: string): Promise<void> {
    await db('org_exchange_rates').withSchema(S).where({ id }).delete();
  }

  async isUsed(id: string): Promise<boolean> {
    const row = await first<{ id: string }>(
      this.knex
        .from(`${S}.acc_fx_rate_snapshots`)
        .select('id')
        .where({ exchange_rate_id: id }),
    );

    return Boolean(row);
  }

  async insertSnapshot(db: Db, data: Record<string, unknown>): Promise<string> {
    const [row] = await db('acc_fx_rate_snapshots')
      .withSchema(S)
      .insert(data)
      .returning<{ id: string }[]>('id');

    return row.id;
  }

  /* ------------------------------ settings -------------------------- */

  async settings(db?: Db): Promise<FxSettingsRow> {
    const row = await first<FxSettingsRow>(
      (db ?? this.knex)
        .from(`${S}.acc_settings`)
        .select(
          'fx_auto_fetch',
          'fx_fetch_interval_hours',
          'fx_max_stale_days',
          'fx_last_fetch_at',
          (db ?? this.knex).raw(
            `to_char(fx_last_fetch_date, 'YYYY-MM-DD') AS fx_last_fetch_date`,
          ),
          'fx_last_fetch_status',
          'fx_last_fetch_error',
        )
        .where({ id: 1 }),
    );

    if (!row) throw new Error('acc_settings row is missing.');

    return row;
  }

  async updateSettings(data: Record<string, unknown>): Promise<void> {
    await this.knex('acc_settings').withSchema(S).where({ id: 1 }).update(data);
  }

  /* ------------------------------ currencies ------------------------ */

  async baseCurrency(db?: Db): Promise<string> {
    const row = await first<{ currency_code: string }>(
      (db ?? this.knex).from(`${S}.restaurant_profile`).select('currency_code'),
    );

    return (row?.currency_code ?? 'JOD').toUpperCase();
  }

  /* currencies of the branches (archived excluded) */
  async branchCurrencies(): Promise<string[]> {
    const rows = await many<{ currency_code: string }>(
      this.knex
        .from(`${S}.branches`)
        .distinct('currency_code')
        .whereNull('archived_at')
        .whereNotNull('currency_code'),
    );

    return rows.map((row) => row.currency_code.toUpperCase());
  }

  async branchCurrencyMap(db: Db, ids: string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();

    const rows = await many<{ id: string; currency_code: string | null }>(
      db.from(`${S}.branches`).select('id', 'currency_code').whereIn('id', ids),
    );

    return new Map(
      rows.flatMap((row) =>
        row.currency_code
          ? [[row.id, row.currency_code.toUpperCase()] as const]
          : [],
      ),
    );
  }

  async staleEntries(): Promise<number> {
    const row = await first<{ total: string }>(
      this.knex
        .from(`${S}.acc_journal_entries`)
        .count('* as total')
        .where('fx_is_stale', true),
    );

    return Number(row?.total ?? 0);
  }

  async hasPostedEntries(db?: Db): Promise<boolean> {
    const row = await first<{ id: string }>(
      (db ?? this.knex)
        .from(`${S}.acc_journal_entries`)
        .select('id')
        .whereIn('status', ['posted', 'reversed']),
    );

    return Boolean(row);
  }
}
