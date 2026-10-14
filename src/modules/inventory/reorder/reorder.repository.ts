import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { applyBranchScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';

import type {
  BranchBalanceRow,
  ReorderAlert,
  ReorderAlertListFilters,
  ReorderAlertRow,
  ReorderItemRow,
} from './reorder.types';

const APP_SCHEMA = 'app';
const ALERTS = 'inv_reorder_alerts';

interface CountRow {
  count: string | number;
}

interface BranchNameRow {
  id: string;
  name: string;
}

@Injectable()
export class ReorderRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  private get knex(): Knex {
    return this.databaseService.getConnection();
  }

  transaction<T>(handler: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
    return this.knex.transaction(handler);
  }

  findItem(
    id: string,
    trx?: Knex.Transaction,
  ): Promise<ReorderItemRow | undefined> {
    return (trx ?? this.knex)<ReorderItemRow>('inv_items')
      .withSchema(APP_SCHEMA)
      .select(
        'id',
        'sku',
        'name',
        'status',
        'base_uom_id',
        'reorder_level',
        'reorder_qty',
        'reorder_uom_id',
        'reorder_level_base',
      )
      .where({ id })
      .first();
  }

  lockItem(
    trx: Knex.Transaction,
    id: string,
  ): Promise<ReorderItemRow | undefined> {
    return trx<ReorderItemRow>('inv_items')
      .withSchema(APP_SCHEMA)
      .select(
        'id',
        'sku',
        'name',
        'status',
        'base_uom_id',
        'reorder_level',
        'reorder_qty',
        'reorder_uom_id',
        'reorder_level_base',
      )
      .where({ id })
      .forUpdate()
      .first();
  }

  async updateItemPolicy(
    trx: Knex.Transaction,
    id: string,
    changes: Record<string, unknown>,
  ): Promise<void> {
    await trx('inv_items').withSchema(APP_SCHEMA).where({ id }).update(changes);
  }

  /*
   * Stock of an item per branch (system warehouses excluded).
   * branchId: undefined → every branch that ever held the item.
   */
  async findBranchBalances(
    db: Knex,
    itemId: string,
    branchId?: string | null,
  ): Promise<BranchBalanceRow[]> {
    const query = db
      .from(`${APP_SCHEMA}.inv_stock_movements as m`)
      .join(`${APP_SCHEMA}.warehouses as w`, 'w.id', 'm.warehouse_id')
      .where('m.item_id', itemId)
      .where('w.is_system', false);

    if (branchId === null) {
      query.whereNull('w.branch_id');
    } else if (branchId !== undefined) {
      query.where('w.branch_id', branchId);
    }

    const rows: unknown = await query
      .select('w.branch_id')
      .select(db.raw('SUM(m.qty_signed)::text AS qty'))
      .groupBy('w.branch_id');

    return rows as BranchBalanceRow[];
  }

  findOpenAlert(
    trx: Knex.Transaction,
    itemId: string,
    branchId: string | null,
  ): Promise<ReorderAlert | undefined> {
    const query = trx<ReorderAlert>(ALERTS)
      .withSchema(APP_SCHEMA)
      .where({ item_id: itemId, status: 'open' });

    return (
      branchId === null
        ? query.whereNull('branch_id')
        : query.where({ branch_id: branchId })
    )
      .forUpdate()
      .first();
  }

  findOpenAlertsOfItem(db: Knex, itemId: string): Promise<ReorderAlert[]> {
    return db<ReorderAlert>(ALERTS)
      .withSchema(APP_SCHEMA)
      .where({ item_id: itemId, status: 'open' });
  }

  findItemBranchBalances(itemId: string): Promise<BranchBalanceRow[]> {
    return this.findBranchBalances(this.knex, itemId);
  }

  findItemOpenAlerts(itemId: string): Promise<ReorderAlert[]> {
    return this.findOpenAlertsOfItem(this.knex, itemId);
  }

  async insertAlert(
    trx: Knex.Transaction,
    data: Record<string, unknown>,
  ): Promise<string> {
    const rows: unknown = await trx(ALERTS)
      .withSchema(APP_SCHEMA)
      .insert(data)
      .returning('id');

    return (rows as { id: string }[])[0].id;
  }

  async updateAlert(
    trx: Knex.Transaction,
    id: string,
    changes: Record<string, unknown>,
  ): Promise<void> {
    await trx(ALERTS).withSchema(APP_SCHEMA).where({ id }).update(changes);
  }

  async findBranchNames(ids: string[]): Promise<BranchNameRow[]> {
    if (ids.length === 0) {
      return [];
    }

    return this.knex<BranchNameRow>('branches')
      .withSchema(APP_SCHEMA)
      .select('id', 'name')
      .whereIn('id', ids);
  }

  /*
   * FR-INV-009 — ordered by shortage: lowest stock / level first.
   */
  async findAlerts(
    filters: ReorderAlertListFilters,
    scope: DataScope,
  ): Promise<ReorderAlertRow[]> {
    const query = this.alertsQuery(filters, scope).select(
      'a.*',
      'i.sku as item_sku',
      'i.name as item_name',
      'i.base_uom_id',
      'i.reorder_qty',
      'i.reorder_uom_id',
      'b.name as branch_name',
    );

    if (filters.status === 'open') {
      query
        .orderByRaw(
          '(a.current_qty / NULLIF(a.reorder_level, 0)) ASC NULLS LAST',
        )
        .orderBy('a.triggered_at', 'asc');
    } else {
      query.orderBy('a.resolved_at', 'desc');
    }

    const rows: unknown = await query
      .limit(filters.limit)
      .offset(filters.offset);

    return rows as ReorderAlertRow[];
  }

  async countAlerts(
    filters: ReorderAlertListFilters,
    scope: DataScope,
  ): Promise<number> {
    const rows = await this.alertsQuery(filters, scope).count<CountRow[]>(
      '* as count',
    );

    return Number(rows[0]?.count ?? 0);
  }

  private alertsQuery(
    filters: ReorderAlertListFilters,
    scope: DataScope,
  ): Knex.QueryBuilder {
    const query = this.knex
      .from(`${APP_SCHEMA}.${ALERTS} as a`)
      .join(`${APP_SCHEMA}.inv_items as i`, 'i.id', 'a.item_id')
      .leftJoin(`${APP_SCHEMA}.branches as b`, 'b.id', 'a.branch_id')
      .where('a.status', filters.status);

    applyBranchScope(query, 'a.branch_id', scope);

    if (filters.branch_id) {
      query.where('a.branch_id', filters.branch_id);
    }

    if (filters.item_id) {
      query.where('a.item_id', filters.item_id);
    }

    return query;
  }
}
