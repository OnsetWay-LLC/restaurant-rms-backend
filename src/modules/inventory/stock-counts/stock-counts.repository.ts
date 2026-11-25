import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { applyBranchScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { ActivationGuardService } from '../../glue/activation-guard.service';
import { NumberingGlueService } from '../../glue/numbering-glue.service';

import type {
  CountBatchRow,
  CountItemRow,
  CountLocationRow,
  CountWarehouseRow,
  ExpectedFilters,
  ExpectedRow,
  StockCount,
  StockCountLine,
  StockCountLineView,
  StockCountListFilters,
  StockCountView,
} from './stock-counts.types';

const APP_SCHEMA = 'app';
const COUNTS = 'inv_stock_counts';
const LINES = 'inv_stock_count_lines';

interface MaxNumberRow {
  max_no: string | number | null;
}

interface CountRow {
  count: string | number;
}

@Injectable()
export class StockCountsRepository {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly numberingGlue: NumberingGlueService,
    private readonly activationGuard: ActivationGuardService,
  ) {}

  get db(): Knex {
    return this.databaseService.getConnection();
  }

  private get knex(): Knex {
    return this.databaseService.getConnection();
  }

  transaction<T>(handler: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
    return this.knex.transaction(handler);
  }

  /*
   * CNT-000001… serialized with an advisory lock (no sequence).
   */
  async nextNumber(
    trx: Knex.Transaction,
    branchId?: string | null,
  ): Promise<string> {
    await this.activationGuard.assert(branchId, 'INV', null, trx);

    /* Z1_GLUE: central numbering settings (prefix / digits) while numbering_central is on */
    return this.numberingGlue.issue(trx, 'inv_count', null, () =>
      this.legacyNextNumber(trx),
    );
  }

  private async legacyNextNumber(trx: Knex.Transaction): Promise<string> {
    await trx.raw("SELECT pg_advisory_xact_lock(hashtext('inv_count_number'))");

    const result = await trx.raw<{ rows: MaxNumberRow[] }>(`
      SELECT MAX(SUBSTRING(count_number FROM 5)::integer) AS max_no
        FROM ${APP_SCHEMA}.${COUNTS}
       WHERE count_number ~ '^CNT-[0-9]+$'
    `);

    const next = Number(result.rows[0]?.max_no ?? 0) + 1;

    return `CNT-${String(next).padStart(6, '0')}`;
  }

  findWarehouse(id: string): Promise<CountWarehouseRow | undefined> {
    return this.knex<CountWarehouseRow>('warehouses')
      .withSchema(APP_SCHEMA)
      .select('id', 'code', 'name', 'branch_id', 'status', 'is_system')
      .where({ id })
      .first();
  }

  lockWarehouse(
    trx: Knex.Transaction,
    id: string,
  ): Promise<CountWarehouseRow | undefined> {
    return trx<CountWarehouseRow>('warehouses')
      .withSchema(APP_SCHEMA)
      .select('id', 'code', 'name', 'branch_id', 'status', 'is_system')
      .where({ id })
      .forUpdate()
      .first();
  }

  findLocation(
    id: string,
    trx?: Knex.Transaction,
  ): Promise<CountLocationRow | undefined> {
    return (trx ?? this.knex)<CountLocationRow>('whs_locations')
      .withSchema(APP_SCHEMA)
      .select('id', 'warehouse_id', 'is_active')
      .where({ id })
      .first();
  }

  findItem(
    id: string,
    trx?: Knex.Transaction,
  ): Promise<CountItemRow | undefined> {
    return (trx ?? this.knex)<CountItemRow>('inv_items')
      .withSchema(APP_SCHEMA)
      .select('id', 'status')
      .where({ id })
      .first();
  }

  findBatch(
    id: string,
    trx?: Knex.Transaction,
  ): Promise<CountBatchRow | undefined> {
    return (trx ?? this.knex)<CountBatchRow>('inv_batches')
      .withSchema(APP_SCHEMA)
      .select('id', 'item_id')
      .where({ id })
      .first();
  }

  async countExistingItems(
    trx: Knex.Transaction,
    ids: string[],
  ): Promise<number> {
    const rows = await trx('inv_items')
      .withSchema(APP_SCHEMA)
      .whereIn('id', ids)
      .count<CountRow[]>('* as count');

    return Number(rows[0]?.count ?? 0);
  }

  /*
   * Serialize with movements on the same items (postMovement locks the
   * item row too); sorted to avoid deadlocks.
   */
  async lockItems(trx: Knex.Transaction, ids: string[]): Promise<void> {
    if (ids.length === 0) {
      return;
    }

    await trx('inv_items')
      .withSchema(APP_SCHEMA)
      .select('id')
      .whereIn('id', ids)
      .orderBy('id', 'asc')
      .forUpdate();
  }

  /*
   * Book quantity per item + shelf + batch (non-zero only).
   */
  async findExpected(
    trx: Knex.Transaction,
    filters: ExpectedFilters,
  ): Promise<ExpectedRow[]> {
    const query = trx
      .from(`${APP_SCHEMA}.inv_stock_movements as m`)
      .where('m.warehouse_id', filters.warehouse_id);

    if (filters.location_id) {
      query.where('m.location_id', filters.location_id);
    }

    if (filters.item_ids && filters.item_ids.length > 0) {
      query.whereIn('m.item_id', filters.item_ids);
    }

    const rows: unknown = await query
      .select('m.item_id', 'm.location_id', 'm.batch_id')
      .select(trx.raw('SUM(m.qty_signed)::text AS qty'))
      .groupBy('m.item_id', 'm.location_id', 'm.batch_id')
      .havingRaw('SUM(m.qty_signed) <> 0');

    return rows as ExpectedRow[];
  }

  async insertCount(
    trx: Knex.Transaction,
    data: Record<string, unknown>,
  ): Promise<StockCount> {
    const rows: unknown = await trx(COUNTS)
      .withSchema(APP_SCHEMA)
      .insert(data)
      .returning('*');

    return (rows as StockCount[])[0];
  }

  async insertLines(
    trx: Knex.Transaction,
    lines: Record<string, unknown>[],
  ): Promise<void> {
    if (lines.length === 0) {
      return;
    }

    for (let start = 0; start < lines.length; start += 1000) {
      await trx(LINES)
        .withSchema(APP_SCHEMA)
        .insert(lines.slice(start, start + 1000));
    }
  }

  async insertLine(
    trx: Knex.Transaction,
    data: Record<string, unknown>,
  ): Promise<StockCountLine> {
    const rows: unknown = await trx(LINES)
      .withSchema(APP_SCHEMA)
      .insert(data)
      .returning('*');

    return (rows as StockCountLine[])[0];
  }

  findOpenByWarehouse(
    trx: Knex.Transaction,
    warehouseId: string,
  ): Promise<StockCount | undefined> {
    return trx<StockCount>(COUNTS)
      .withSchema(APP_SCHEMA)
      .where({ warehouse_id: warehouseId })
      .whereIn('status', ['open', 'pending_approval'])
      .first();
  }

  findById(id: string): Promise<StockCount | undefined> {
    return this.knex<StockCount>(COUNTS)
      .withSchema(APP_SCHEMA)
      .where({ id })
      .first();
  }

  lockById(trx: Knex.Transaction, id: string): Promise<StockCount | undefined> {
    return trx<StockCount>(COUNTS)
      .withSchema(APP_SCHEMA)
      .where({ id })
      .forUpdate()
      .first();
  }

  async updateCount(
    trx: Knex.Transaction,
    id: string,
    changes: Record<string, unknown>,
  ): Promise<void> {
    await trx(COUNTS).withSchema(APP_SCHEMA).where({ id }).update(changes);
  }

  findLines(trx: Knex.Transaction, countId: string): Promise<StockCountLine[]> {
    return trx<StockCountLine>(LINES)
      .withSchema(APP_SCHEMA)
      .where({ count_id: countId })
      .orderBy('id', 'asc');
  }

  async updateLine(
    trx: Knex.Transaction,
    id: string,
    changes: Record<string, unknown>,
  ): Promise<void> {
    await trx(LINES).withSchema(APP_SCHEMA).where({ id }).update(changes);
  }

  /*
   * FR-WHS-012 — freeze / unfreeze done by a full count.
   */
  async freezeWarehouse(
    trx: Knex.Transaction,
    id: string,
    reason: string,
    actorUserId: string,
  ): Promise<void> {
    await trx('warehouses').withSchema(APP_SCHEMA).where({ id }).update({
      status: 'frozen',
      is_active: false,
      frozen_at: new Date(),
      frozen_reason: reason,
      frozen_by: actorUserId,
      updated_at: new Date(),
    });
  }

  async unfreezeWarehouse(trx: Knex.Transaction, id: string): Promise<void> {
    await trx('warehouses').withSchema(APP_SCHEMA).where({ id }).update({
      status: 'active',
      is_active: true,
      frozen_at: null,
      frozen_reason: null,
      frozen_by: null,
      updated_at: new Date(),
    });
  }

  async findViewById(id: string): Promise<StockCountView | undefined> {
    const rows: unknown = await this.viewQuery().where('c.id', id).limit(1);

    return (rows as StockCountView[])[0];
  }

  async findMany(
    filters: StockCountListFilters,
    scope: DataScope,
  ): Promise<StockCountView[]> {
    const query = this.viewQuery();

    this.applyFilters(query, filters, scope);

    const rows: unknown = await query
      .orderBy('c.created_at', 'desc')
      .limit(filters.limit)
      .offset(filters.offset);

    return rows as StockCountView[];
  }

  async count(
    filters: StockCountListFilters,
    scope: DataScope,
  ): Promise<number> {
    const query = this.knex.from(`${APP_SCHEMA}.${COUNTS} as c`);

    this.applyFilters(query, filters, scope);

    const rows = await query.count<CountRow[]>('* as count');

    return Number(rows[0]?.count ?? 0);
  }

  async findLineViews(countId: string): Promise<StockCountLineView[]> {
    const rows: unknown = await this.knex
      .from(`${APP_SCHEMA}.${LINES} as cl`)
      .join(`${APP_SCHEMA}.inv_items as i`, 'i.id', 'cl.item_id')
      .leftJoin(`${APP_SCHEMA}.whs_locations as l`, 'l.id', 'cl.location_id')
      .leftJoin(`${APP_SCHEMA}.inv_batches as b`, 'b.id', 'cl.batch_id')
      .where('cl.count_id', countId)
      .select(
        'cl.*',
        'i.sku as item_sku',
        'i.name as item_name',
        'i.base_uom_id',
        'l.code as location_code',
        'l.name as location_name',
        'b.batch_no',
        this.knex.raw("to_char(b.expiry_date, 'YYYY-MM-DD') AS expiry_date"),
      )
      .orderByRaw(
        'l.code ASC NULLS LAST, i.sku ASC, b.expiry_date ASC NULLS LAST',
      );

    return rows as StockCountLineView[];
  }

  private viewQuery(): Knex.QueryBuilder {
    return this.knex
      .from(`${APP_SCHEMA}.${COUNTS} as c`)
      .join(`${APP_SCHEMA}.warehouses as w`, 'w.id', 'c.warehouse_id')
      .leftJoin(`${APP_SCHEMA}.whs_locations as l`, 'l.id', 'c.location_id')
      .select(
        'c.*',
        'w.code as warehouse_code',
        'w.name as warehouse_name',
        'l.code as location_code',
        this.knex.raw(
          `(SELECT COUNT(*)::int FROM ${APP_SCHEMA}.${LINES} x WHERE x.count_id = c.id) AS lines_total`,
        ),
        this.knex.raw(
          `(SELECT COUNT(*)::int FROM ${APP_SCHEMA}.${LINES} x WHERE x.count_id = c.id AND x.counted_qty IS NOT NULL) AS lines_counted`,
        ),
      );
  }

  private applyFilters(
    query: Knex.QueryBuilder,
    filters: StockCountListFilters,
    scope: DataScope,
  ): void {
    applyBranchScope(query, 'c.branch_id', scope);

    if (filters.warehouse_id) {
      query.where('c.warehouse_id', filters.warehouse_id);
    }

    if (filters.status) {
      query.where('c.status', filters.status);
    }

    if (filters.count_type) {
      query.where('c.count_type', filters.count_type);
    }
  }
}
