import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';

import { pgUuidArray } from '../n7/n7.common';

import type { ScheduleCalcRow } from './depreciation.calc';
import type {
  DepreciationRunRow,
  DisposalRow,
  DisposalView,
  DueScheduleRow,
  FaCategory,
  FaEventRow,
  FaSettings,
  FixedAsset,
  FixedAssetView,
  ForecastRow,
  RegisterRow,
  RunErrorRow,
  ScheduleRowView,
} from './fixed-assets.types';

const APP = 'app';

export interface AccountCheckRow {
  id: string;
  book_branch_id: string;
  is_active: boolean;
  is_postable: boolean;
  account_type: string;
}

export interface AssetListFilters {
  book_ids: string[];
  branch_id?: string;
  category_id?: string;
  status?: string;
  q?: string;
  limit: number;
  offset: number;
}

interface CountRow {
  total: string;
}

interface NumberRow {
  max_no: number | null;
}

@Injectable()
export class FixedAssetsRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  connection(): Knex {
    return this.databaseService.getConnection();
  }

  transaction<T>(handler: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
    return this.connection().transaction(handler);
  }

  private db(trx?: Knex): Knex {
    return trx ?? this.connection();
  }

  /* ------------------------------ settings ------------------------------ */

  async getSettings(trx?: Knex): Promise<FaSettings> {
    const row = await this.db(trx)<FaSettings>('acc_fa_settings')
      .withSchema(APP)
      .where({ id: 1 })
      .first<FaSettings | undefined>();

    if (!row) {
      throw new Error('acc_fa_settings row is missing.');
    }

    return row;
  }

  async updateSettings(
    data: Record<string, unknown>,
    userId: string,
  ): Promise<void> {
    await this.connection()('acc_fa_settings')
      .withSchema(APP)
      .where({ id: 1 })
      .update({
        ...data,
        updated_at: this.connection().fn.now(),
        updated_by: userId,
      });
  }

  /* ----------------------------- categories ----------------------------- */

  async listCategories(
    bookIds: string[],
    bookId?: string,
  ): Promise<FaCategory[]> {
    const query = this.connection()('acc_fa_categories')
      .withSchema(APP)
      .select<FaCategory[]>('*')
      .whereIn('book_branch_id', bookIds)
      .orderBy('code');

    if (bookId) {
      void query.where({ book_branch_id: bookId });
    }

    return await query;
  }

  async findCategory(id: string, trx?: Knex): Promise<FaCategory | undefined> {
    return await this.db(trx)('acc_fa_categories')
      .withSchema(APP)
      .where({ id })
      .first<FaCategory | undefined>();
  }

  async insertCategory(data: Record<string, unknown>): Promise<FaCategory> {
    const [row] = await this.connection()('acc_fa_categories')
      .withSchema(APP)
      .insert(data)
      .returning<FaCategory[]>('*');

    if (!row) {
      throw new Error('Failed to create the category.');
    }

    return row;
  }

  async updateCategory(
    id: string,
    data: Record<string, unknown>,
  ): Promise<FaCategory> {
    const [row] = await this.connection()('acc_fa_categories')
      .withSchema(APP)
      .where({ id })
      .update(data)
      .returning<FaCategory[]>('*');

    if (!row) {
      throw new Error('Failed to update the category.');
    }

    return row;
  }

  async categoryHasPostedDepreciation(id: string): Promise<boolean> {
    const result: { rows: Array<{ n: string }> } = await this.connection().raw(
      `SELECT COUNT(*)::text AS n
         FROM ${APP}.acc_fa_depreciation_schedule s
         JOIN ${APP}.acc_fixed_assets a ON a.id = s.asset_id
        WHERE a.category_id = ? AND s.status = 'posted'`,
      [id],
    );

    return Number(result.rows[0]?.n ?? 0) > 0;
  }

  /* ------------------------------- accounts ------------------------------ */

  async findAccounts(ids: string[], trx?: Knex): Promise<AccountCheckRow[]> {
    return await this.db(trx)('acc_accounts')
      .withSchema(APP)
      .select<AccountCheckRow[]>(
        'id',
        'book_branch_id',
        'is_active',
        'is_postable',
        'account_type',
      )
      .whereIn('id', ids);
  }

  /* -------------------------------- assets ------------------------------- */

  async nextAssetNumber(trx: Knex.Transaction): Promise<string> {
    await trx.raw("SELECT pg_advisory_xact_lock(hashtext('acc_fa_number'))");

    const result: { rows: NumberRow[] } = await trx.raw(
      `SELECT MAX(SUBSTRING(asset_number FROM 4)::integer) AS max_no
         FROM ${APP}.acc_fixed_assets`,
    );

    return `FA-${String(Number(result.rows[0]?.max_no ?? 0) + 1).padStart(6, '0')}`;
  }

  async insertAsset(
    trx: Knex.Transaction,
    data: Record<string, unknown>,
  ): Promise<FixedAsset> {
    const [row] = await trx('acc_fixed_assets')
      .withSchema(APP)
      .insert(data)
      .returning<FixedAsset[]>('*');

    if (!row) {
      throw new Error('Failed to create the asset.');
    }

    return row;
  }

  async findAsset(
    id: string,
    trx?: Knex,
    lock = false,
  ): Promise<FixedAsset | undefined> {
    const query = this.db(trx)('acc_fixed_assets')
      .withSchema(APP)
      .where({ id });

    if (lock) {
      void query.forUpdate();
    }

    return await query.first<FixedAsset | undefined>();
  }

  async findAssetView(id: string): Promise<FixedAssetView | undefined> {
    const result: { rows: FixedAssetView[] } = await this.connection().raw(
      `SELECT a.*, c.code AS category_code, c.name_ar AS category_name_ar,
              b.name AS branch_name,
              (a.acquisition_cost - a.accumulated_depreciation)::text AS book_value
         FROM ${APP}.acc_fixed_assets a
         JOIN ${APP}.acc_fa_categories c ON c.id = a.category_id
         LEFT JOIN ${APP}.branches b ON b.id = a.branch_id
        WHERE a.id = ?`,
      [id],
    );

    return result.rows[0];
  }

  async listAssets(
    filters: AssetListFilters,
  ): Promise<{ items: FixedAssetView[]; total: number }> {
    const where: string[] = ['a.branch_id = ANY(?::uuid[])'];
    const params: Knex.RawBinding[] = [pgUuidArray(filters.book_ids)];

    if (filters.branch_id) {
      where.push('a.branch_id = ?');
      params.push(filters.branch_id);
    }

    if (filters.category_id) {
      where.push('a.category_id = ?');
      params.push(filters.category_id);
    }

    if (filters.status) {
      where.push('a.status = ?');
      params.push(filters.status);
    }

    if (filters.q) {
      where.push(
        '(a.name ILIKE ? OR a.asset_number ILIKE ? OR a.serial_no ILIKE ?)',
      );
      const like = `%${filters.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

      params.push(like, like, like);
    }

    const clause = where.join(' AND ');
    const rows: { rows: FixedAssetView[] } = await this.connection().raw(
      `SELECT a.*, c.code AS category_code, c.name_ar AS category_name_ar,
              b.name AS branch_name,
              (a.acquisition_cost - a.accumulated_depreciation)::text AS book_value
         FROM ${APP}.acc_fixed_assets a
         JOIN ${APP}.acc_fa_categories c ON c.id = a.category_id
         LEFT JOIN ${APP}.branches b ON b.id = a.branch_id
        WHERE ${clause}
        ORDER BY a.asset_number
        LIMIT ? OFFSET ?`,
      [...params, filters.limit, filters.offset],
    );
    const count: { rows: CountRow[] } = await this.connection().raw(
      `SELECT COUNT(*)::text AS total FROM ${APP}.acc_fixed_assets a WHERE ${clause}`,
      params,
    );

    return { items: rows.rows, total: Number(count.rows[0]?.total ?? 0) };
  }

  async updateAsset(
    trx: Knex.Transaction,
    id: string,
    data: Record<string, unknown>,
  ): Promise<FixedAsset> {
    const [row] = await trx('acc_fixed_assets')
      .withSchema(APP)
      .where({ id })
      .update({ ...data, updated_at: trx.fn.now() })
      .returning<FixedAsset[]>('*');

    if (!row) {
      throw new Error('Failed to update the asset.');
    }

    return row;
  }

  async addAccumulated(
    trx: Knex.Transaction,
    id: string,
    amount: string,
  ): Promise<void> {
    await trx.raw(
      `UPDATE ${APP}.acc_fixed_assets
          SET accumulated_depreciation = accumulated_depreciation + ?::numeric,
              updated_at = now()
        WHERE id = ?`,
      [amount, id],
    );
  }

  async hasPostedDepreciation(assetId: string, trx?: Knex): Promise<boolean> {
    const row = await this.db(trx)('acc_fa_depreciation_schedule')
      .withSchema(APP)
      .where({ asset_id: assetId, status: 'posted' })
      .first<{ id: string } | undefined>('id');

    return Boolean(row);
  }

  /* ------------------------------- schedule ------------------------------ */

  async insertSchedule(
    trx: Knex.Transaction,
    assetId: string,
    rows: ScheduleCalcRow[],
  ): Promise<void> {
    if (rows.length === 0) return;

    await trx('acc_fa_depreciation_schedule')
      .withSchema(APP)
      .insert(
        rows.map((row) => ({ ...row, asset_id: assetId, status: 'planned' })),
      );
  }

  async listSchedule(assetId: string): Promise<ScheduleRowView[]> {
    return await this.connection()('acc_fa_depreciation_schedule')
      .withSchema(APP)
      .select<ScheduleRowView[]>('*')
      .where({ asset_id: assetId })
      .whereNot({ status: 'cancelled' })
      .orderBy('period_month');
  }

  async cancelPlanned(
    trx: Knex.Transaction,
    assetId: string,
    fromMonth?: string,
  ): Promise<void> {
    const query = trx('acc_fa_depreciation_schedule')
      .withSchema(APP)
      .where({ asset_id: assetId, status: 'planned' });

    if (fromMonth) {
      void query.where('period_month', '>=', fromMonth);
    }

    await query.update({ status: 'cancelled' });
  }

  async countPlanned(trx: Knex.Transaction, assetId: string): Promise<number> {
    const result: { rows: CountRow[] } = await trx.raw(
      `SELECT COUNT(*)::text AS total
         FROM ${APP}.acc_fa_depreciation_schedule
        WHERE asset_id = ? AND status = 'planned'`,
      [assetId],
    );

    return Number(result.rows[0]?.total ?? 0);
  }

  async plannedBefore(
    trx: Knex.Transaction,
    assetId: string,
    month: string,
  ): Promise<string[]> {
    const rows = await trx('acc_fa_depreciation_schedule')
      .withSchema(APP)
      .select<Array<{ period_month: string }>>('period_month')
      .where({ asset_id: assetId, status: 'planned' })
      .where('period_month', '<', month)
      .orderBy('period_month');

    return rows.map((row) => row.period_month);
  }

  async lastPostedMonth(
    trx: Knex.Transaction,
    assetId: string,
  ): Promise<{ period_month: string; seq: number } | undefined> {
    return await trx('acc_fa_depreciation_schedule')
      .withSchema(APP)
      .select('period_month', 'seq')
      .where({ asset_id: assetId, status: 'posted' })
      .orderBy('period_month', 'desc')
      .first<{ period_month: string; seq: number } | undefined>();
  }

  async findDue(
    trx: Knex.Transaction,
    month: string,
    branchId: string | null,
  ): Promise<DueScheduleRow[]> {
    const result: { rows: DueScheduleRow[] } = await trx.raw(
      `SELECT s.id AS schedule_id, a.id AS asset_id, a.asset_number, a.name,
              a.branch_id, a.cost_center_id, s.amount::text AS amount, s.seq,
              s.period_month::text AS period_month,
              a.useful_life_months, c.expense_account_id, c.accumulated_account_id
         FROM ${APP}.acc_fa_depreciation_schedule s
         JOIN ${APP}.acc_fixed_assets a ON a.id = s.asset_id
         JOIN ${APP}.acc_fa_categories c ON c.id = a.category_id
        WHERE s.status = 'planned'
          AND s.period_month <= ?::date
          AND (a.status = 'active'
               OR (a.status = 'disposal_pending'
                   AND s.period_month < COALESCE(
                         (SELECT date_trunc('month', d.disposal_date)::date
                            FROM ${APP}.acc_fa_disposals d
                           WHERE d.asset_id = a.id AND d.status = 'pending'
                           LIMIT 1),
                         '0001-01-01'::date)))
          AND (?::uuid IS NULL OR a.branch_id = ?::uuid)
        ORDER BY s.period_month, a.branch_id, a.asset_number
          FOR UPDATE OF s SKIP LOCKED`,
      [month, branchId, branchId],
    );

    return result.rows;
  }

  /* branches that have active assets with planned rows up to the month */
  async dueBranches(month: string, branchId: string | null): Promise<string[]> {
    const result: { rows: Array<{ branch_id: string }> } =
      await this.connection().raw(
        `SELECT DISTINCT a.branch_id
         FROM ${APP}.acc_fa_depreciation_schedule s
         JOIN ${APP}.acc_fixed_assets a ON a.id = s.asset_id
        WHERE s.status = 'planned'
          AND s.period_month <= ?::date
          AND (a.status = 'active'
               OR (a.status = 'disposal_pending'
                   AND s.period_month < COALESCE(
                         (SELECT date_trunc('month', d.disposal_date)::date
                            FROM ${APP}.acc_fa_disposals d
                           WHERE d.asset_id = a.id AND d.status = 'pending'
                           LIMIT 1),
                         '0001-01-01'::date)))
          AND (?::uuid IS NULL OR a.branch_id = ?::uuid)`,
        [month, branchId, branchId],
      );

    return result.rows.map((row) => row.branch_id);
  }

  async finishFullyDepreciated(
    trx: Knex.Transaction,
    assetIds: string[],
  ): Promise<void> {
    await trx.raw(
      `UPDATE ${APP}.acc_fixed_assets a
          SET status = 'fully_depreciated', updated_at = now()
        WHERE a.id = ANY(?::uuid[])
          AND a.status = 'active'
          AND NOT EXISTS (
                SELECT 1 FROM ${APP}.acc_fa_depreciation_schedule s
                 WHERE s.asset_id = a.id AND s.status = 'planned')`,
      [pgUuidArray(assetIds)],
    );
  }

  async markPosted(
    trx: Knex.Transaction,
    scheduleIds: string[],
    entryId: string | null,
    runId: string,
  ): Promise<void> {
    await trx('acc_fa_depreciation_schedule')
      .withSchema(APP)
      .whereIn('id', scheduleIds)
      .update({
        status: 'posted',
        journal_entry_id: entryId,
        run_id: runId,
        posted_at: trx.fn.now(),
      });
  }

  /* --------------------------------- runs -------------------------------- */

  async insertRun(data: Record<string, unknown>): Promise<DepreciationRunRow> {
    const [row] = await this.connection()('acc_fa_depreciation_runs')
      .withSchema(APP)
      .insert(data)
      .returning<DepreciationRunRow[]>('*');

    if (!row) {
      throw new Error('Failed to create the run.');
    }

    return row;
  }

  async finishRun(
    id: string,
    data: {
      status: string;
      assets_count: number;
      entries_count: number;
      total_amount: string;
      errors: RunErrorRow[];
    },
  ): Promise<DepreciationRunRow> {
    const [row] = await this.connection()('acc_fa_depreciation_runs')
      .withSchema(APP)
      .where({ id })
      .update({
        status: data.status,
        assets_count: data.assets_count,
        entries_count: data.entries_count,
        total_amount: data.total_amount,
        errors: JSON.stringify(data.errors),
        finished_at: this.connection().fn.now(),
      })
      .returning<DepreciationRunRow[]>('*');

    if (!row) {
      throw new Error('Failed to finish the run.');
    }

    return row;
  }

  async listRuns(limit: number, offset: number): Promise<DepreciationRunRow[]> {
    return await this.connection()('acc_fa_depreciation_runs')
      .withSchema(APP)
      .select<DepreciationRunRow[]>('*')
      .orderBy('started_at', 'desc')
      .limit(limit)
      .offset(offset);
  }

  async findRun(id: string): Promise<DepreciationRunRow | undefined> {
    return await this.connection()('acc_fa_depreciation_runs')
      .withSchema(APP)
      .where({ id })
      .first<DepreciationRunRow | undefined>();
  }

  async runEntries(
    runId: string,
  ): Promise<
    Array<{ journal_entry_id: string; amount: string; assets: string }>
  > {
    const result: {
      rows: Array<{ journal_entry_id: string; amount: string; assets: string }>;
    } = await this.connection().raw(
      `SELECT journal_entry_id, SUM(amount)::text AS amount, COUNT(*)::text AS assets
         FROM ${APP}.acc_fa_depreciation_schedule
        WHERE run_id = ? AND journal_entry_id IS NOT NULL
        GROUP BY journal_entry_id`,
      [runId],
    );

    return result.rows;
  }

  async monthAlreadyRun(month: string): Promise<boolean> {
    const result: { rows: Array<{ id: string }> } = await this.connection().raw(
      `SELECT id FROM ${APP}.acc_fa_depreciation_runs
        WHERE period_month = ?::date AND triggered_by = 'job'
          AND (status IN ('completed', 'running') OR started_at > now() - interval '12 hours')
        LIMIT 1`,
      [month],
    );

    return result.rows.length > 0;
  }

  /* ------------------------------- disposals ------------------------------ */

  async insertDisposal(
    trx: Knex.Transaction,
    data: Record<string, unknown>,
  ): Promise<DisposalRow> {
    const [row] = await trx('acc_fa_disposals')
      .withSchema(APP)
      .insert(data)
      .returning<DisposalRow[]>('*');

    if (!row) {
      throw new Error('Failed to create the disposal.');
    }

    return row;
  }

  async findDisposal(
    id: string,
    trx?: Knex,
    lock = false,
  ): Promise<DisposalRow | undefined> {
    const query = this.db(trx)('acc_fa_disposals')
      .withSchema(APP)
      .where({ id });

    if (lock) {
      void query.forUpdate();
    }

    return await query.first<DisposalRow | undefined>();
  }

  async updateDisposal(
    trx: Knex.Transaction,
    id: string,
    data: Record<string, unknown>,
  ): Promise<DisposalRow> {
    const [row] = await trx('acc_fa_disposals')
      .withSchema(APP)
      .where({ id })
      .update(data)
      .returning<DisposalRow[]>('*');

    if (!row) {
      throw new Error('Failed to update the disposal.');
    }

    return row;
  }

  async listDisposalsOfAsset(assetId: string): Promise<DisposalRow[]> {
    return await this.connection()('acc_fa_disposals')
      .withSchema(APP)
      .select<DisposalRow[]>('*')
      .where({ asset_id: assetId })
      .orderBy('requested_at', 'desc');
  }

  async listDisposals(
    bookIds: string[],
    status: string | undefined,
  ): Promise<DisposalView[]> {
    const result: { rows: DisposalView[] } = await this.connection().raw(
      `SELECT d.*, a.asset_number, a.name AS asset_name, a.branch_id
         FROM ${APP}.acc_fa_disposals d
         JOIN ${APP}.acc_fixed_assets a ON a.id = d.asset_id
        WHERE a.branch_id = ANY(?::uuid[])
          AND (?::text IS NULL OR d.status = ?::text)
        ORDER BY d.requested_at DESC
        LIMIT 200`,
      [pgUuidArray(bookIds), status ?? null, status ?? null],
    );

    return result.rows;
  }

  /* --------------------------------- events ------------------------------- */

  async insertEvent(
    trx: Knex,
    assetId: string,
    eventType: string,
    payload: unknown,
    userId: string | null,
    journalEntryId?: string | null,
  ): Promise<void> {
    await trx('acc_fa_events')
      .withSchema(APP)
      .insert({
        asset_id: assetId,
        event_type: eventType,
        payload: JSON.stringify(payload ?? {}),
        journal_entry_id: journalEntryId ?? null,
        actor_user_id: userId,
      });
  }

  async listEvents(assetId: string): Promise<FaEventRow[]> {
    return await this.connection()('acc_fa_events')
      .withSchema(APP)
      .select<FaEventRow[]>('*')
      .where({ asset_id: assetId })
      .orderBy('created_at', 'desc')
      .limit(200);
  }

  /* -------------------------------- reports ------------------------------- */

  async register(
    bookIds: string[],
    asOf: string,
    branchId: string | null,
    categoryId: string | null,
  ): Promise<RegisterRow[]> {
    const result: { rows: RegisterRow[] } = await this.connection().raw(
      `SELECT a.id AS asset_id, a.asset_number, a.name, a.branch_id,
              b.name AS branch_name, c.code AS category_code,
              c.name_ar AS category_name_ar,
              a.acquisition_date::text AS acquisition_date, a.status,
              a.acquisition_cost::text AS cost,
              COALESCE(d.acc, 0)::text AS accumulated_as_of,
              (a.acquisition_cost - COALESCE(d.acc, 0))::text AS book_value_as_of
         FROM ${APP}.acc_fixed_assets a
         JOIN ${APP}.acc_fa_categories c ON c.id = a.category_id
         LEFT JOIN ${APP}.branches b ON b.id = a.branch_id
         LEFT JOIN LATERAL (
              SELECT SUM(s.amount) AS acc
                FROM ${APP}.acc_fa_depreciation_schedule s
               WHERE s.asset_id = a.id AND s.status = 'posted'
                 AND s.period_month <= date_trunc('month', ?::date)::date
         ) d ON true
        WHERE a.branch_id = ANY(?::uuid[])
          AND a.acquisition_date <= ?::date
          AND (a.status <> 'disposed' OR a.disposed_at > ?::date)
          AND (?::uuid IS NULL OR a.branch_id = ?::uuid)
          AND (?::uuid IS NULL OR a.category_id = ?::uuid)
        ORDER BY a.asset_number`,
      [
        asOf,
        pgUuidArray(bookIds),
        asOf,
        asOf,
        branchId,
        branchId,
        categoryId,
        categoryId,
      ],
    );

    return result.rows;
  }

  async forecast(
    bookIds: string[],
    fromMonth: string,
    toMonth: string,
    branchId: string | null,
  ): Promise<ForecastRow[]> {
    const result: { rows: ForecastRow[] } = await this.connection().raw(
      `SELECT s.period_month::text AS period_month, a.branch_id,
              SUM(s.amount)::text AS amount, COUNT(*)::integer AS assets_count
         FROM ${APP}.acc_fa_depreciation_schedule s
         JOIN ${APP}.acc_fixed_assets a ON a.id = s.asset_id
        WHERE s.status = 'planned'
          AND a.branch_id = ANY(?::uuid[])
          AND s.period_month BETWEEN ?::date AND ?::date
          AND (?::uuid IS NULL OR a.branch_id = ?::uuid)
        GROUP BY s.period_month, a.branch_id
        ORDER BY s.period_month, a.branch_id`,
      [pgUuidArray(bookIds), fromMonth, toMonth, branchId, branchId],
    );

    return result.rows;
  }
}
