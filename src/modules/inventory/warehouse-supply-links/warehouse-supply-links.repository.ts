import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';

import type {
  CreateWarehouseSupplyLinkRecord,
  LinkedWarehouseOption,
  SupplyLinkFilters,
  WarehouseSupplyLink,
  WarehouseSupplyLinkView,
} from './warehouse-supply-links.types';

const APP_SCHEMA = 'app';

export interface SupplierRow {
  id: string;
  status: string;
  archived_at: Date | null;
}

@Injectable()
export class WarehouseSupplyLinksRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  get knex(): Knex {
    return this.databaseService.getConnection();
  }

  transaction<T>(handler: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
    return this.knex.transaction(handler);
  }

  private viewQuery(db: Knex | Knex.Transaction): Knex.QueryBuilder {
    return db('warehouse_supply_links as l')
      .withSchema(APP_SCHEMA)
      .leftJoin('warehouses as sw', 'sw.id', 'l.source_warehouse_id')
      .leftJoin('branches as sb', 'sb.id', 'sw.branch_id')
      .leftJoin('pur_suppliers as sp', 'sp.id', 'l.source_supplier_id')
      .innerJoin('warehouses as tw', 'tw.id', 'l.target_warehouse_id')
      .leftJoin('branches as tb', 'tb.id', 'tw.branch_id')
      .select(
        'l.id',
        'l.source_type',
        'l.source_warehouse_id',
        'l.source_supplier_id',
        'l.target_warehouse_id',
        'l.priority',
        'l.is_active',
        'l.origin',
        'l.created_at',
        'l.updated_at',
        'sw.code as source_warehouse_code',
        'sw.name as source_warehouse_name',
        'sw.warehouse_type as source_warehouse_type',
        'sw.branch_id as source_branch_id',
        'sb.name as source_branch_name',
        'sp.code as source_supplier_code',
        'sp.name as source_supplier_name',
        'tw.code as target_warehouse_code',
        'tw.name as target_warehouse_name',
        'tw.warehouse_type as target_warehouse_type',
        'tw.branch_id as target_branch_id',
        'tb.name as target_branch_name',
      );
  }

  async findView(
    id: string,
    db?: Knex | Knex.Transaction,
  ): Promise<WarehouseSupplyLinkView | undefined> {
    const row: unknown = await this.viewQuery(db ?? this.knex)
      .where('l.id', id)
      .first();

    return row as WarehouseSupplyLinkView | undefined;
  }

  async findAll(
    filters: SupplyLinkFilters,
  ): Promise<WarehouseSupplyLinkView[]> {
    const query = this.viewQuery(this.knex);

    if (filters.warehouse_id) {
      const warehouseId = filters.warehouse_id;

      query.where((builder) => {
        void builder
          .where('l.source_warehouse_id', warehouseId)
          .orWhere('l.target_warehouse_id', warehouseId);
      });
    }

    if (filters.source_type) {
      query.where('l.source_type', filters.source_type);
    }

    if (filters.origin) {
      query.where('l.origin', filters.origin);
    }

    if (filters.is_active !== undefined) {
      query.where('l.is_active', filters.is_active);
    }

    if (filters.supplier_id) {
      const supplierId = filters.supplier_id;

      query.where('l.source_type', 'supplier').where((builder) => {
        void builder
          .whereNull('l.source_supplier_id')
          .orWhere('l.source_supplier_id', supplierId);
      });
    }

    const rows: unknown = await query
      .orderBy('l.source_type', 'desc')
      .orderBy('tw.warehouse_type', 'asc')
      .orderBy('tw.code', 'asc')
      .orderBy('l.priority', 'asc');

    return rows as WarehouseSupplyLinkView[];
  }

  findById(
    id: string,
    db?: Knex | Knex.Transaction,
  ): Promise<WarehouseSupplyLink | undefined> {
    return (db ?? this.knex)<WarehouseSupplyLink>('warehouse_supply_links')
      .withSchema(APP_SCHEMA)
      .where({ id })
      .first();
  }

  async findDuplicate(
    data: Pick<
      CreateWarehouseSupplyLinkRecord,
      | 'source_type'
      | 'source_warehouse_id'
      | 'source_supplier_id'
      | 'target_warehouse_id'
    >,
    db?: Knex | Knex.Transaction,
  ): Promise<WarehouseSupplyLink | undefined> {
    const query = (db ?? this.knex)<WarehouseSupplyLink>(
      'warehouse_supply_links',
    )
      .withSchema(APP_SCHEMA)
      .where({
        source_type: data.source_type,
        target_warehouse_id: data.target_warehouse_id,
      });

    if (data.source_type === 'warehouse') {
      query.where('source_warehouse_id', data.source_warehouse_id as string);
    } else if (data.source_supplier_id) {
      query.where('source_supplier_id', data.source_supplier_id);
    } else {
      query.whereNull('source_supplier_id');
    }

    return query.first();
  }

  async create(
    data: CreateWarehouseSupplyLinkRecord,
    db?: Knex | Knex.Transaction,
  ): Promise<void> {
    await (db ?? this.knex)('warehouse_supply_links')
      .withSchema(APP_SCHEMA)
      .insert(data);
  }

  async update(
    id: string,
    data: Partial<
      Pick<WarehouseSupplyLink, 'priority' | 'is_active' | 'origin'>
    > & { updated_by: string },
    db?: Knex | Knex.Transaction,
  ): Promise<void> {
    await (db ?? this.knex)('warehouse_supply_links')
      .withSchema(APP_SCHEMA)
      .where({ id })
      .update({ ...data, updated_at: new Date() });
  }

  async delete(id: string, db?: Knex | Knex.Transaction): Promise<void> {
    await (db ?? this.knex)('warehouse_supply_links')
      .withSchema(APP_SCHEMA)
      .where({ id })
      .del();
  }

  deleteAutoLinks(trx: Knex.Transaction): Promise<number> {
    return trx('warehouse_supply_links')
      .withSchema(APP_SCHEMA)
      .where({ origin: 'auto' })
      .del();
  }

  async setMode(
    trx: Knex.Transaction,
    mode: 'automatic' | 'manual',
    actorUserId: string,
  ): Promise<void> {
    await trx('inv_settings').withSchema(APP_SCHEMA).where({ id: 1 }).update({
      supply_link_mode: mode,
      updated_at: trx.fn.now(),
      updated_by: actorUserId,
    });
  }

  findSupplier(id: string): Promise<SupplierRow | undefined> {
    return this.knex<SupplierRow>('pur_suppliers')
      .withSchema(APP_SCHEMA)
      .select('id', 'status', 'archived_at')
      .where({ id })
      .first();
  }

  /*
   * D9 — the warehouses at the other end of active links.
   * direction 'targets': links FROM warehouseId; 'sources': links TO it.
   */
  async linkedWarehouses(
    direction: 'targets' | 'sources',
    warehouseId: string,
  ): Promise<LinkedWarehouseOption[]> {
    const own =
      direction === 'targets' ? 'source_warehouse_id' : 'target_warehouse_id';
    const other =
      direction === 'targets' ? 'target_warehouse_id' : 'source_warehouse_id';

    const rows: unknown = await this.knex('warehouse_supply_links as l')
      .withSchema(APP_SCHEMA)
      .innerJoin('warehouses as w', 'w.id', `l.${other}`)
      .leftJoin('branches as b', 'b.id', 'w.branch_id')
      .select(
        'l.id as link_id',
        'w.id as warehouse_id',
        'w.code',
        'w.name',
        'w.warehouse_type',
        'w.branch_id',
        'b.name as branch_name',
        'w.status',
        'l.priority',
      )
      .where('l.source_type', 'warehouse')
      .where(`l.${own}`, warehouseId)
      .where('l.is_active', true)
      .whereNull('w.archived_at')
      .where('w.is_system', false)
      .orderBy('l.priority', 'asc')
      .orderBy('w.warehouse_type', 'asc')
      .orderBy('w.code', 'asc');

    return rows as LinkedWarehouseOption[];
  }

  /*
   * D9 / E1 — warehouses that may receive from this supplier
   * (its own links plus the "any supplier" ones).
   */
  async supplierTargets(supplierId: string): Promise<LinkedWarehouseOption[]> {
    const rows: unknown = await this.knex('warehouse_supply_links as l')
      .withSchema(APP_SCHEMA)
      .innerJoin('warehouses as w', 'w.id', 'l.target_warehouse_id')
      .leftJoin('branches as b', 'b.id', 'w.branch_id')
      .distinctOn('w.id')
      .select(
        'l.id as link_id',
        'w.id as warehouse_id',
        'w.code',
        'w.name',
        'w.warehouse_type',
        'w.branch_id',
        'b.name as branch_name',
        'w.status',
        'l.priority',
      )
      .where('l.source_type', 'supplier')
      .where((builder) => {
        void builder
          .whereNull('l.source_supplier_id')
          .orWhere('l.source_supplier_id', supplierId);
      })
      .where('l.is_active', true)
      .whereNull('w.archived_at')
      .where('w.is_system', false)
      .orderBy('w.id')
      .orderBy('l.priority', 'asc');

    return rows as LinkedWarehouseOption[];
  }
}
