import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';

import type {
  AuditRow,
  BranchRate,
  BranchRow,
  BranchTaxConfig,
  BranchTaxView,
  ExemptItem,
  TaxGroup,
  TaxRate,
  TaxSettings,
} from './tax.types';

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

const RATE_COLUMNS = [
  'r.id',
  'r.tax_group_id',
  'g.code as tax_group_code',
  'g.name as tax_group_name',
  'r.country_code',
  'r.rate_value',
  'r.effective_from',
  'r.effective_to',
  'r.created_by',
  'r.created_at',
  'r.cancelled_at',
];

const BRANCH_RATE_COLUMNS = [
  'r.id',
  'r.branch_id',
  'b.name as branch_name',
  'r.tax_group_id',
  'g.code as tax_group_code',
  'g.name as tax_group_name',
  'r.rate_value',
  'r.effective_from',
  'r.effective_to',
  'r.reason',
  'r.created_by',
  'u.full_name as created_by_name',
  'r.created_at',
  'r.ended_at',
  'r.cancelled_at',
];

@Injectable()
export class TaxRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  get knex(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ dates --------------------------- */

  async todayIn(timezone: string, db: Db = this.knex): Promise<string> {
    const result = await db.raw<{ rows: { d: string }[] }>(
      'SELECT (now() AT TIME ZONE ?)::date::text AS d',
      [timezone],
    );

    return result.rows[0]?.d ?? '';
  }

  /* ------------------------------ branches ------------------------ */

  findBranch(id: string): Promise<BranchRow | undefined> {
    return first(
      this.knex
        .from(`${S}.branches`)
        .select(
          'id',
          'code',
          'name',
          'country_code',
          'currency_code',
          'timezone_code',
          'is_head_office',
          'status',
        )
        .where({ id }),
    );
  }

  /*
   * The channels a branch sells on (branches.sales_channels).
   */
  async branchSalesChannels(id: string): Promise<string[]> {
    const row = await first<{ sales_channels: string[] | null }>(
      this.knex.from(`${S}.branches`).select('sales_channels').where({ id }),
    );

    return row?.sales_channels ?? [];
  }

  findHeadOffice(): Promise<BranchRow | undefined> {
    return first(
      this.knex
        .from(`${S}.branches`)
        .select(
          'id',
          'code',
          'name',
          'country_code',
          'currency_code',
          'timezone_code',
          'is_head_office',
          'status',
        )
        .where({ is_head_office: true }),
    );
  }

  listBranchesWithConfig(): Promise<BranchTaxView[]> {
    return many(
      this.knex
        .from(`${S}.branches as b`)
        .leftJoin(`${S}.tax_branch_config as c`, 'c.branch_id', 'b.id')
        .select(
          'b.id',
          'b.code',
          'b.name',
          'b.country_code',
          'b.currency_code',
          'b.timezone_code',
          'b.is_head_office',
          'b.status',
          'c.tax_registration_number',
          'c.commercial_registration_number',
          'c.einvoice_system',
          'c.exemption_approval_threshold',
          this.knex.raw(
            `(SELECT count(*)::int FROM ${S}.tax_branch_rates r
              WHERE r.branch_id = b.id AND r.cancelled_at IS NULL
                AND (r.effective_to IS NULL
                     OR r.effective_to >= (now() AT TIME ZONE b.timezone_code)::date))
             AS active_overrides`,
          ),
        )
        .orderBy([
          { column: 'b.is_head_office', order: 'desc' },
          { column: 'b.name', order: 'asc' },
        ]),
    );
  }

  findBranchConfig(branchId: string): Promise<BranchTaxConfig | undefined> {
    return first(
      this.knex
        .from(`${S}.tax_branch_config`)
        .select('*')
        .where({ branch_id: branchId }),
    );
  }

  /* The other branch that already owns this tax / commercial number. */
  async findRegistrationOwner(
    field: 'tax_registration_number' | 'commercial_registration_number',
    value: string,
    exceptBranchId: string,
  ): Promise<{ branch_id: string } | undefined> {
    return first<{ branch_id: string }>(
      this.knex
        .from(`${S}.tax_branch_config`)
        .select('branch_id')
        .where(field, value)
        .whereNot('branch_id', exceptBranchId),
    );
  }

  async upsertBranchConfig(
    trx: Db,
    branchId: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await trx('tax_branch_config')
      .withSchema(S)
      .insert({ branch_id: branchId, ...data })
      .onConflict('branch_id')
      .merge(data);
  }

  /* ------------------------------ settings ------------------------ */

  async getSettings(db: Db = this.knex): Promise<TaxSettings> {
    const row = await first<TaxSettings>(
      db
        .from(`${S}.tax_settings`)
        .select(
          'tax_basis',
          'price_includes_tax',
          'service_charge_enabled',
          'service_charge_rate',
          'service_charge_taxable',
          'service_charge_treatment',
          'service_charge_channels',
          'tax_period_months',
          'tax_period_start_date',
          'updated_by',
          'updated_at',
        )
        .where({ id: 1 }),
    );

    return row as TaxSettings;
  }

  async lockSettings(trx: Knex.Transaction): Promise<TaxSettings> {
    await trx
      .from(`${S}.tax_settings`)
      .select('id')
      .where({ id: 1 })
      .forUpdate();

    return this.getSettings(trx);
  }

  async updateSettings(trx: Db, data: Record<string, unknown>): Promise<void> {
    await trx('tax_settings').withSchema(S).where({ id: 1 }).update(data);
  }

  listExemptItems(): Promise<ExemptItem[]> {
    return many(
      this.knex
        .from(`${S}.tax_service_charge_exempt_items as e`)
        .join(`${S}.mnu_items as i`, 'i.id', 'e.item_id')
        .select('e.item_id', 'i.name')
        .orderBy('i.name'),
    );
  }

  async existingItemIds(ids: string[]): Promise<string[]> {
    if (ids.length === 0) return [];

    const rows = await many<{ id: string }>(
      this.knex.from(`${S}.mnu_items`).select('id').whereIn('id', ids),
    );

    return rows.map((row) => row.id);
  }

  async replaceExemptItems(
    trx: Knex.Transaction,
    ids: string[],
    actor: string,
  ): Promise<void> {
    await trx('tax_service_charge_exempt_items').withSchema(S).delete();

    if (ids.length > 0) {
      await trx('tax_service_charge_exempt_items')
        .withSchema(S)
        .insert(ids.map((id) => ({ item_id: id, created_by: actor })));
    }
  }

  /* ------------------------------ groups -------------------------- */

  listGroups(includeInactive: boolean): Promise<TaxGroup[]> {
    const query = this.knex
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
      .orderBy('code');

    if (!includeInactive) query.where({ is_active: true });

    return many(query);
  }

  findGroup(id: string, db: Db = this.knex): Promise<TaxGroup | undefined> {
    return first(
      db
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
        .where({ id }),
    );
  }

  findGroupByCode(
    code: string,
    db: Db = this.knex,
  ): Promise<TaxGroup | undefined> {
    return first(
      db
        .from(`${S}.tax_groups`)
        .select('id', 'code', 'tax_treatment', 'is_active')
        .where({ code }),
    );
  }

  async lockGroup(
    trx: Knex.Transaction,
    id: string,
  ): Promise<TaxGroup | undefined> {
    await trx.from(`${S}.tax_groups`).select('id').where({ id }).forUpdate();

    return this.findGroup(id, trx);
  }

  async insertGroup(trx: Db, data: Record<string, unknown>): Promise<string> {
    const rows = await many<{ id: string }>(
      trx('tax_groups').withSchema(S).insert(data).returning('id'),
    );

    return rows[0].id;
  }

  async updateGroup(
    trx: Db,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await trx('tax_groups').withSchema(S).where({ id }).update(data);
  }

  async groupUsage(
    code: string,
    id: string,
  ): Promise<{
    menu_items: number;
    channels: number;
  }> {
    const items = await first<{ n: number }>(
      this.knex
        .from(`${S}.mnu_items as i`)
        .select(this.knex.raw('count(*)::int as n'))
        .where('i.default_tax_group_code', code)
        .orWhereExists(
          this.knex
            .from(`${S}.mnu_item_tax_groups as t`)
            .select(this.knex.raw('1'))
            .whereRaw('t.item_id = i.id')
            .andWhere('t.tax_group_code', code),
        ),
    );
    const channels = await first<{ n: number }>(
      this.knex
        .from(`${S}.tax_channel_groups`)
        .select(this.knex.raw('count(*)::int as n'))
        .where({ tax_group_id: id }),
    );

    /*
     * Combos (default group or per channel) count as menu use too.
     */
    const combos = await first<{ n: number }>(
      this.knex
        .from(`${S}.mnu_combos as c`)
        .select(this.knex.raw('count(*)::int as n'))
        .whereNot('c.status', 'archived')
        .andWhere((builder) => {
          void builder
            .where('c.default_tax_group_code', code)
            .orWhereExists(
              this.knex
                .from(`${S}.mnu_combo_tax_groups as t`)
                .select(this.knex.raw('1'))
                .whereRaw('t.combo_id = c.id')
                .andWhere('t.tax_group_code', code),
            );
        }),
    );

    return {
      menu_items: (items?.n ?? 0) + (combos?.n ?? 0),
      channels: channels?.n ?? 0,
    };
  }

  /* ------------------------------ head office rates --------------- */

  listRates(filter: {
    tax_group_id?: string;
    country_code?: string;
    as_of?: string;
    include_cancelled?: boolean;
  }): Promise<TaxRate[]> {
    const query = this.knex
      .from(`${S}.tax_rates as r`)
      .join(`${S}.tax_groups as g`, 'g.id', 'r.tax_group_id')
      .select(RATE_COLUMNS)
      .orderBy([
        { column: 'g.code', order: 'asc' },
        { column: 'r.country_code', order: 'asc' },
        { column: 'r.effective_from', order: 'desc' },
      ]);

    if (filter.tax_group_id) query.where('r.tax_group_id', filter.tax_group_id);
    if (filter.country_code) query.where('r.country_code', filter.country_code);
    if (!filter.include_cancelled || filter.as_of)
      query.whereNull('r.cancelled_at');
    if (filter.as_of) {
      query.where('r.effective_from', '<=', filter.as_of).andWhere((q) => {
        void q
          .whereNull('r.effective_to')
          .orWhere('r.effective_to', '>=', filter.as_of as string);
      });
    }

    return many(query);
  }

  findRate(id: string, db: Db = this.knex): Promise<TaxRate | undefined> {
    return first(
      db
        .from(`${S}.tax_rates as r`)
        .join(`${S}.tax_groups as g`, 'g.id', 'r.tax_group_id')
        .select(RATE_COLUMNS)
        .where('r.id', id),
    );
  }

  /*
   * Live (not cancelled) rates of one group + country.
   */
  liveRates(
    trx: Db,
    groupId: string,
    countryCode: string,
  ): Promise<
    { id: string; effective_from: string; effective_to: string | null }[]
  > {
    return many(
      trx
        .from(`${S}.tax_rates`)
        .select('id', 'effective_from', 'effective_to')
        .where({ tax_group_id: groupId, country_code: countryCode })
        .whereNull('cancelled_at')
        .orderBy('effective_from'),
    );
  }

  async insertRate(trx: Db, data: Record<string, unknown>): Promise<string> {
    const rows = await many<{ id: string }>(
      trx('tax_rates').withSchema(S).insert(data).returning('id'),
    );

    return rows[0].id;
  }

  async updateRate(
    trx: Db,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await trx('tax_rates').withSchema(S).where({ id }).update(data);
  }

  /*
   * Head office rate of a group for a country on a date.
   */
  async rateOn(
    groupId: string,
    countryCode: string,
    date: string,
  ): Promise<string | null> {
    const row = await first<{ rate_value: string }>(
      this.knex
        .from(`${S}.tax_rates`)
        .select('rate_value')
        .where({ tax_group_id: groupId, country_code: countryCode })
        .whereNull('cancelled_at')
        .where('effective_from', '<=', date)
        .andWhere((q) => {
          void q.whereNull('effective_to').orWhere('effective_to', '>=', date);
        }),
    );

    return row?.rate_value ?? null;
  }

  /*
   * Groups (active, standard) without a head office rate on the date
   * for one of the countries.
   */
  async missingRates(
    countries: string[],
    date: string,
  ): Promise<{ country_code: string; tax_group_code: string }[]> {
    if (countries.length === 0) return [];

    const result = await this.knex.raw<{
      rows: { country_code: string; tax_group_code: string }[];
    }>(
      `SELECT c.country_code, g.code AS tax_group_code
         FROM ${S}.tax_groups g
         CROSS JOIN unnest(CAST(? AS text[])) AS c(country_code)
        WHERE g.is_active AND g.tax_treatment = 'standard'
          AND NOT EXISTS (
            SELECT 1 FROM ${S}.tax_rates r
             WHERE r.tax_group_id = g.id AND r.country_code = c.country_code
               AND r.cancelled_at IS NULL
               AND r.effective_from <= CAST(? AS date)
               AND (r.effective_to IS NULL OR r.effective_to >= CAST(? AS date)))
        ORDER BY c.country_code, g.code`,
      [countries, date, date],
    );

    return result.rows;
  }

  /* ------------------------------ branch overrides ---------------- */

  listBranchRates(filter: {
    branch_id?: string;
    current_only?: boolean;
  }): Promise<(BranchRate & { country_code: string; today: string })[]> {
    const query = this.knex
      .from(`${S}.tax_branch_rates as r`)
      .join(`${S}.branches as b`, 'b.id', 'r.branch_id')
      .join(`${S}.tax_groups as g`, 'g.id', 'r.tax_group_id')
      .leftJoin(`${S}.sec_users as u`, 'u.id', 'r.created_by')
      .select([
        ...BRANCH_RATE_COLUMNS,
        'b.country_code',
        this.knex.raw(
          '(now() AT TIME ZONE b.timezone_code)::date::text as today',
        ),
      ])
      .orderBy([
        { column: 'b.name', order: 'asc' },
        { column: 'g.code', order: 'asc' },
        { column: 'r.effective_from', order: 'desc' },
      ]);

    if (filter.branch_id) query.where('r.branch_id', filter.branch_id);
    if (filter.current_only) {
      query.whereNull('r.cancelled_at').andWhere((q) => {
        void q
          .whereNull('r.effective_to')
          .orWhereRaw(
            'r.effective_to >= (now() AT TIME ZONE b.timezone_code)::date',
          );
      });
    }

    return many(query);
  }

  findBranchRate(
    id: string,
    db: Db = this.knex,
  ): Promise<BranchRate | undefined> {
    return first(
      db
        .from(`${S}.tax_branch_rates as r`)
        .join(`${S}.branches as b`, 'b.id', 'r.branch_id')
        .join(`${S}.tax_groups as g`, 'g.id', 'r.tax_group_id')
        .leftJoin(`${S}.sec_users as u`, 'u.id', 'r.created_by')
        .select(BRANCH_RATE_COLUMNS)
        .where('r.id', id),
    );
  }

  liveBranchRates(
    trx: Db,
    branchId: string,
    groupId: string,
  ): Promise<
    { id: string; effective_from: string; effective_to: string | null }[]
  > {
    return many(
      trx
        .from(`${S}.tax_branch_rates`)
        .select('id', 'effective_from', 'effective_to')
        .where({ branch_id: branchId, tax_group_id: groupId })
        .whereNull('cancelled_at')
        .orderBy('effective_from'),
    );
  }

  async insertBranchRate(
    trx: Db,
    data: Record<string, unknown>,
  ): Promise<string> {
    const rows = await many<{ id: string }>(
      trx('tax_branch_rates').withSchema(S).insert(data).returning('id'),
    );

    return rows[0].id;
  }

  async updateBranchRate(
    trx: Db,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await trx('tax_branch_rates').withSchema(S).where({ id }).update(data);
  }

  async branchRateOn(
    branchId: string,
    groupId: string,
    date: string,
  ): Promise<{ id: string; rate_value: string } | null> {
    const row = await first<{ id: string; rate_value: string }>(
      this.knex
        .from(`${S}.tax_branch_rates`)
        .select('id', 'rate_value')
        .where({ branch_id: branchId, tax_group_id: groupId })
        .whereNull('cancelled_at')
        .where('effective_from', '<=', date)
        .andWhere((q) => {
          void q.whereNull('effective_to').orWhere('effective_to', '>=', date);
        }),
    );

    return row ?? null;
  }

  /* ------------------------------ channels ------------------------ */

  listChannelGroups(): Promise<
    {
      channel: string;
      tax_group_id: string;
      tax_group_code: string;
      tax_group_name: string;
      tax_group_active: boolean;
    }[]
  > {
    return many(
      this.knex
        .from(`${S}.tax_channel_groups as c`)
        .join(`${S}.tax_groups as g`, 'g.id', 'c.tax_group_id')
        .select(
          'c.channel',
          'c.tax_group_id',
          'g.code as tax_group_code',
          'g.name as tax_group_name',
          'g.is_active as tax_group_active',
        ),
    );
  }

  findChannelGroup(
    trx: Db,
    channel: string,
  ): Promise<{ channel: string; tax_group_id: string } | undefined> {
    return first(
      trx
        .from(`${S}.tax_channel_groups`)
        .select('channel', 'tax_group_id')
        .where({ channel }),
    );
  }

  async setChannelGroup(
    trx: Db,
    channel: string,
    groupId: string | null,
    actor: string,
  ): Promise<void> {
    if (groupId === null) {
      await trx('tax_channel_groups').withSchema(S).where({ channel }).delete();
      return;
    }

    const data = {
      tax_group_id: groupId,
      updated_by: actor,
      updated_at: new Date(),
    };

    await trx('tax_channel_groups')
      .withSchema(S)
      .insert({ channel, ...data })
      .onConflict('channel')
      .merge(data);
  }

  /* ------------------------------ menu links ---------------------- */

  /*
   * Tax group codes used by the menu (setup status).
   */
  async menuTaxCodes(): Promise<{
    categories: {
      id: string;
      parent_category_id: string | null;
      tax_group_code: string | null;
    }[];
    items: {
      id: string;
      category_id: string;
      default_tax_group_code: string | null;
    }[];
    channels: { item_id: string; tax_group_code: string }[];
    combos: { tax_group_code: string | null }[];
  }> {
    const categories = await many<{
      id: string;
      parent_category_id: string | null;
      tax_group_code: string | null;
    }>(
      this.knex
        .from(`${S}.mnu_categories`)
        .select('id', 'parent_category_id', 'tax_group_code'),
    );
    const items = await many<{
      id: string;
      category_id: string;
      default_tax_group_code: string | null;
    }>(
      this.knex
        .from(`${S}.mnu_items`)
        .select('id', 'category_id', 'default_tax_group_code')
        .where({ status: 'active' }),
    );
    const channels = await many<{ item_id: string; tax_group_code: string }>(
      this.knex
        .from(`${S}.mnu_item_tax_groups`)
        .select('item_id', 'tax_group_code'),
    );

    const combos = await many<{ tax_group_code: string | null }>(
      this.knex
        .from(`${S}.mnu_combos`)
        .select('default_tax_group_code as tax_group_code')
        .where({ status: 'active' }),
    );
    /*
     * Combo groups per channel (menu v2) are checked like the others.
     */
    const comboChannels = await many<{ tax_group_code: string | null }>(
      this.knex.from(`${S}.mnu_combo_tax_groups`).select('tax_group_code'),
    );

    combos.push(...comboChannels);

    return { categories, items, channels, combos };
  }

  /* ------------------------------ audit --------------------------- */

  async audit(
    trx: Db,
    entry: {
      entity: string;
      entity_id?: string | null;
      branch_id?: string | null;
      action: string;
      old_values?: unknown;
      new_values?: unknown;
      changed_by: string;
    },
  ): Promise<void> {
    await trx('tax_config_audit')
      .withSchema(S)
      .insert({
        entity: entry.entity,
        entity_id: entry.entity_id ?? null,
        branch_id: entry.branch_id ?? null,
        action: entry.action,
        old_values:
          entry.old_values === undefined
            ? null
            : JSON.stringify(entry.old_values),
        new_values:
          entry.new_values === undefined
            ? null
            : JSON.stringify(entry.new_values),
        changed_by: entry.changed_by,
      });
  }

  async listAudit(filter: {
    entity?: string;
    branch_id?: string;
    page: number;
    limit: number;
  }): Promise<{ items: AuditRow[]; total: number }> {
    const base = this.knex.from(`${S}.tax_config_audit as a`);

    if (filter.entity) base.where('a.entity', filter.entity);
    if (filter.branch_id) base.where('a.branch_id', filter.branch_id);

    const total = await first<{ n: number }>(
      base.clone().select(this.knex.raw('count(*)::int as n')),
    );
    const items = await many<AuditRow>(
      base
        .clone()
        .leftJoin(`${S}.sec_users as u`, 'u.id', 'a.changed_by')
        .select(
          'a.id',
          'a.entity',
          'a.entity_id',
          'a.branch_id',
          'a.action',
          'a.old_values',
          'a.new_values',
          'a.changed_by',
          'u.full_name as changed_by_name',
          'a.changed_at',
        )
        .orderBy('a.changed_at', 'desc')
        .limit(filter.limit)
        .offset((filter.page - 1) * filter.limit),
    );

    return { items, total: total?.n ?? 0 };
  }
}
