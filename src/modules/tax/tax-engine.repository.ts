import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';

import type {
  CalculationLogDetail,
  CalculationLogRow,
} from './tax-engine.types';
import type { SpecialRule } from './special-tax';
import type { TaxGroup } from './tax.types';

const S = 'app';

async function many<T>(query: Knex.QueryBuilder): Promise<T[]> {
  const rows: unknown = await query;

  return rows as T[];
}

async function first<T>(query: Knex.QueryBuilder): Promise<T | undefined> {
  const row: unknown = await query.first();

  return row as T | undefined;
}

const LOG_COLUMNS = [
  'l.id',
  'l.branch_id',
  'b.name as branch_name',
  'l.channel',
  'l.source_document_type',
  'l.source_document_id',
  'l.tax_date',
  'l.currency_code',
  'l.raw_amount',
  'l.rounded_amount',
  'l.rounding_adjustment',
  'l.exemption_id',
  'l.exempted_amount',
  'l.estimated',
  'l.client_occurred_at',
  'l.server_received_at',
  'l.created_by',
  'u.full_name as created_by_name',
];

/*
 * TAX part T-2 — reads for tax.compute and the calculation log.
 */
@Injectable()
export class TaxEngineRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  get knex(): Knex {
    return this.databaseService.getConnection();
  }

  async localDate(at: Date, timezone: string): Promise<string> {
    const result = await this.knex.raw<{ rows: { d: string }[] }>(
      'SELECT (CAST(? AS timestamptz) AT TIME ZONE ?)::date::text AS d',
      [at.toISOString(), timezone],
    );

    return result.rows[0]?.d ?? '';
  }

  itemsByIds(ids: string[]): Promise<
    {
      id: string;
      category_id: string;
      default_tax_group_code: string | null;
    }[]
  > {
    if (ids.length === 0) return Promise.resolve([]);

    return many(
      this.knex
        .from(`${S}.mnu_items`)
        .select('id', 'category_id', 'default_tax_group_code')
        .whereIn('id', ids),
    );
  }

  combosByIds(ids: string[]): Promise<
    {
      id: string;
      category_id: string | null;
      default_tax_group_code: string | null;
    }[]
  > {
    if (ids.length === 0) return Promise.resolve([]);

    return many(
      this.knex
        .from(`${S}.mnu_combos`)
        .select('id', 'category_id', 'default_tax_group_code')
        .whereIn('id', ids),
    );
  }

  itemChannelGroups(
    ids: string[],
    channel: string,
  ): Promise<{ item_id: string; tax_group_code: string }[]> {
    if (ids.length === 0) return Promise.resolve([]);

    return many(
      this.knex
        .from(`${S}.mnu_item_tax_groups`)
        .select('item_id', 'tax_group_code')
        .whereIn('item_id', ids)
        .andWhere({ channel }),
    );
  }

  /*
   * Combo tax group per channel (menu v2, frontend issue 2.15).
   */
  comboChannelGroups(
    ids: string[],
    channel: string,
  ): Promise<{ combo_id: string; tax_group_code: string }[]> {
    if (ids.length === 0) return Promise.resolve([]);

    return many(
      this.knex
        .from(`${S}.mnu_combo_tax_groups`)
        .select('combo_id', 'tax_group_code')
        .whereIn('combo_id', ids)
        .andWhere({ channel }),
    );
  }

  categories(): Promise<
    {
      id: string;
      parent_category_id: string | null;
      tax_group_code: string | null;
    }[]
  > {
    return many(
      this.knex
        .from(`${S}.mnu_categories`)
        .select('id', 'parent_category_id', 'tax_group_code'),
    );
  }

  groupsByCodes(codes: string[]): Promise<TaxGroup[]> {
    if (codes.length === 0) return Promise.resolve([]);

    return many(
      this.knex
        .from(`${S}.tax_groups`)
        .select(
          'id',
          'code',
          'name',
          'description',
          'tax_treatment',
          'is_active',
          'created_at',
          'updated_at',
        )
        .whereIn('code', codes),
    );
  }

  async serviceChargeExempt(ids: string[]): Promise<Set<string>> {
    if (ids.length === 0) return new Set();

    const rows = await many<{ item_id: string }>(
      this.knex
        .from(`${S}.tax_service_charge_exempt_items`)
        .select('item_id')
        .whereIn('item_id', ids),
    );

    return new Set(rows.map((row) => row.item_id));
  }

  /*
   * A combo is exempt from the service charge when every item it can
   * contain is on the exempt list.
   */
  async serviceChargeExemptCombos(ids: string[]): Promise<Set<string>> {
    if (ids.length === 0) return new Set();

    const result = await this.knex.raw<{ rows: { combo_id: string }[] }>(
      `SELECT s.combo_id
         FROM ${S}.mnu_combo_slots s
         JOIN ${S}.mnu_combo_slot_items si ON si.combo_slot_id = s.id
         LEFT JOIN ${S}.tax_service_charge_exempt_items e
           ON e.item_id = si.item_id
        WHERE s.combo_id = ANY (?::uuid[])
        GROUP BY s.combo_id
       HAVING bool_and(e.item_id IS NOT NULL)`,
      [ids],
    );

    return new Set(result.rows.map((row) => row.combo_id));
  }

  /*
   * X5: the special tax rule of each tagged menu item on a date (the tags
   * and dated rates of the tax return setup). `rate` is null when the group
   * has no rate on that day, so the engine can refuse instead of dropping
   * the tax silently.
   */
  async specialRulesFor(
    itemIds: string[],
    country: string,
    on: string,
  ): Promise<
    Map<
      string,
      {
        group_code: string;
        calc_method: SpecialRule['calc_method'];
        rate: string | null;
      }
    >
  > {
    if (itemIds.length === 0) return new Map();

    const result = await this.knex.raw<{
      rows: {
        item_id: string;
        group_code: string;
        calc_method: SpecialRule['calc_method'];
        rate: string | null;
      }[];
    }>(
      `SELECT t.item_id::text AS item_id, g.code AS group_code, g.calc_method,
              r.rate_value::text AS rate
         FROM ${S}.tax_special_item_tags t
         JOIN ${S}.tax_special_groups g
           ON g.id = t.special_group_id AND g.is_active AND g.country_code = ?
         LEFT JOIN LATERAL (
           SELECT rate_value FROM ${S}.tax_special_group_rates
            WHERE group_id = g.id AND cancelled_at IS NULL AND effective_from <= ?::date
              AND (effective_to IS NULL OR effective_to >= ?::date)
            ORDER BY effective_from DESC LIMIT 1
         ) r ON true
        WHERE t.scope = 'menu_item' AND t.item_id = ANY (?::uuid[])`,
      [country, on, on, itemIds],
    );

    return new Map(
      result.rows.map((row) => [
        row.item_id,
        {
          group_code: row.group_code,
          calc_method: row.calc_method,
          rate: row.rate,
        },
      ]),
    );
  }

  async insertLog(
    db: Knex | Knex.Transaction,
    data: Record<string, unknown>,
  ): Promise<string> {
    const rows = await many<{ id: string }>(
      db('tax_calculation_log').withSchema(S).insert(data).returning('id'),
    );

    return rows[0].id;
  }

  async listLogs(filter: {
    date_from: string;
    date_to: string;
    branch_id?: string;
    source_document_type?: string;
    source_document_id?: string;
    page: number;
    limit: number;
  }): Promise<{ items: CalculationLogRow[]; total: number }> {
    const base = this.knex
      .from(`${S}.tax_calculation_log as l`)
      .where('l.tax_date', '>=', filter.date_from)
      .andWhere('l.tax_date', '<=', filter.date_to);

    if (filter.branch_id) void base.where('l.branch_id', filter.branch_id);
    if (filter.source_document_type)
      void base.where('l.source_document_type', filter.source_document_type);
    if (filter.source_document_id)
      void base.where('l.source_document_id', filter.source_document_id);

    const total = await first<{ n: number }>(
      base.clone().select(this.knex.raw('count(*)::int as n')),
    );
    const items = await many<CalculationLogRow>(
      base
        .clone()
        .join(`${S}.branches as b`, 'b.id', 'l.branch_id')
        .leftJoin(`${S}.sec_users as u`, 'u.id', 'l.created_by')
        .select(LOG_COLUMNS)
        .orderBy('l.server_received_at', 'desc')
        .limit(filter.limit)
        .offset((filter.page - 1) * filter.limit),
    );

    return { items, total: total?.n ?? 0 };
  }

  findLog(id: string): Promise<CalculationLogDetail | undefined> {
    return first(
      this.knex
        .from(`${S}.tax_calculation_log as l`)
        .join(`${S}.branches as b`, 'b.id', 'l.branch_id')
        .leftJoin(`${S}.sec_users as u`, 'u.id', 'l.created_by')
        .select([
          ...LOG_COLUMNS,
          'l.request_payload',
          'l.response_payload',
          'l.breakdown',
        ])
        .where('l.id', id),
    );
  }
}
