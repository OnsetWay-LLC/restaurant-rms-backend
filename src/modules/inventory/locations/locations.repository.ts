import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';

import type {
  ItemDefaultLocationView,
  LocationBalanceFilters,
  LocationBalanceRow,
  LocationWarehouseRow,
  SumRow,
  WarehouseLocation,
  WarehouseLocationView,
} from './locations.types';

const APP_SCHEMA = 'app';
const TABLE_NAME = 'whs_locations';

interface ItemRow {
  id: string;
  status: string;
}

interface DefaultLocationRow {
  item_id: string;
  warehouse_id: string;
  location_id: string;
}

@Injectable()
export class LocationsRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  private get knex(): Knex {
    return this.databaseService.getConnection();
  }

  transaction<T>(handler: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
    return this.knex.transaction(handler);
  }

  findWarehouse(id: string): Promise<LocationWarehouseRow | undefined> {
    return this.knex<LocationWarehouseRow>('warehouses')
      .withSchema(APP_SCHEMA)
      .select('id', 'code', 'name', 'branch_id', 'is_system')
      .where({ id })
      .first();
  }

  findItem(id: string): Promise<ItemRow | undefined> {
    return this.knex<ItemRow>('inv_items')
      .withSchema(APP_SCHEMA)
      .select('id', 'status')
      .where({ id })
      .first();
  }

  async findByWarehouse(
    warehouseId: string,
    includeInactive: boolean,
  ): Promise<WarehouseLocationView[]> {
    const query = this.knex
      .from(`${APP_SCHEMA}.${TABLE_NAME} as l`)
      .leftJoin(
        `${APP_SCHEMA}.inv_stock_movements as m`,
        'm.location_id',
        'l.id',
      )
      .where('l.warehouse_id', warehouseId)
      .whereNull('l.archived_at')
      .select('l.*')
      .select(
        this.knex.raw('COALESCE(SUM(m.qty_signed), 0)::text AS qty_on_hand'),
      )
      .groupBy('l.id')
      .orderBy('l.code', 'asc');

    if (!includeInactive) {
      query.where('l.is_active', true);
    }

    return (await query) as WarehouseLocationView[];
  }

  findById(
    id: string,
    trx?: Knex.Transaction,
  ): Promise<WarehouseLocation | undefined> {
    return (trx ?? this.knex)<WarehouseLocation>(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({ id })
      .first();
  }

  lockById(
    trx: Knex.Transaction,
    id: string,
  ): Promise<WarehouseLocation | undefined> {
    return trx<WarehouseLocation>(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({ id })
      .forUpdate()
      .first();
  }

  findByCode(
    warehouseId: string,
    code: string,
  ): Promise<WarehouseLocation | undefined> {
    return this.knex<WarehouseLocation>(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({ warehouse_id: warehouseId })
      .whereRaw('LOWER(code) = LOWER(?)', [code])
      .first();
  }

  async insert(data: Record<string, unknown>): Promise<WarehouseLocation> {
    const [row] = await this.knex(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .insert(data)
      .returning<WarehouseLocation[]>('*');

    if (!row) {
      throw new Error('Failed to create location.');
    }

    return row;
  }

  async update(
    trx: Knex.Transaction,
    id: string,
    data: Record<string, unknown>,
  ): Promise<WarehouseLocation> {
    const [row] = await trx(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({ id })
      .update(data)
      .returning<WarehouseLocation[]>('*');

    if (!row) {
      throw new Error('Failed to update location.');
    }

    return row;
  }

  async sumAtLocation(trx: Knex.Transaction, id: string): Promise<string> {
    const rows = await trx('inv_stock_movements')
      .withSchema(APP_SCHEMA)
      .where({ location_id: id })
      .sum<SumRow[]>('qty_signed as qty');

    return rows[0]?.qty ?? '0';
  }

  /*
   * A deactivated shelf stops being a default shelf.
   */
  async deleteDefaultsOfLocation(
    trx: Knex.Transaction,
    locationId: string,
  ): Promise<void> {
    await trx('inv_item_default_locations')
      .withSchema(APP_SCHEMA)
      .where({ location_id: locationId })
      .delete();
  }

  async findItemDefaults(itemId: string): Promise<ItemDefaultLocationView[]> {
    return (await this.knex
      .from(`${APP_SCHEMA}.inv_item_default_locations as d`)
      .join(`${APP_SCHEMA}.warehouses as w`, 'w.id', 'd.warehouse_id')
      .join(`${APP_SCHEMA}.${TABLE_NAME} as l`, 'l.id', 'd.location_id')
      .where('d.item_id', itemId)
      .select(
        'd.item_id',
        'd.warehouse_id',
        'w.code as warehouse_code',
        'w.name as warehouse_name',
        'w.branch_id',
        'd.location_id',
        'l.code as location_code',
        'l.name as location_name',
      )
      .orderBy('w.code', 'asc')) as ItemDefaultLocationView[];
  }

  async upsertDefault(
    itemId: string,
    warehouseId: string,
    locationId: string,
    actorUserId: string,
  ): Promise<void> {
    await this.knex<DefaultLocationRow>('inv_item_default_locations')
      .withSchema(APP_SCHEMA)
      .insert({
        item_id: itemId,
        warehouse_id: warehouseId,
        location_id: locationId,
      })
      .onConflict(['item_id', 'warehouse_id'])
      .merge({ location_id: locationId });

    await this.knex('inv_item_default_locations')
      .withSchema(APP_SCHEMA)
      .where({ item_id: itemId, warehouse_id: warehouseId })
      .update({ updated_at: this.knex.fn.now(), updated_by: actorUserId });
  }

  async deleteDefault(itemId: string, warehouseId: string): Promise<number> {
    return this.knex('inv_item_default_locations')
      .withSchema(APP_SCHEMA)
      .where({ item_id: itemId, warehouse_id: warehouseId })
      .delete();
  }

  /*
   * Stock per shelf / item / batch of one warehouse.
   */
  async findLocationBalances(
    filters: LocationBalanceFilters,
  ): Promise<LocationBalanceRow[]> {
    const query = this.knex
      .from(`${APP_SCHEMA}.inv_stock_movements as m`)
      .join(`${APP_SCHEMA}.inv_items as i`, 'i.id', 'm.item_id')
      .leftJoin(`${APP_SCHEMA}.${TABLE_NAME} as l`, 'l.id', 'm.location_id')
      .leftJoin(`${APP_SCHEMA}.inv_batches as b`, 'b.id', 'm.batch_id')
      .where('m.warehouse_id', filters.warehouse_id)
      .select(
        'm.warehouse_id',
        'm.location_id',
        'l.code as location_code',
        'l.name as location_name',
        'm.item_id',
        'i.sku as item_sku',
        'i.name as item_name',
        'm.batch_id',
        'b.batch_no',
        this.knex.raw('b.expiry_date::text AS expiry_date'),
      )
      .select(this.knex.raw('SUM(m.qty_signed)::text AS qty_on_hand'))
      .groupBy(
        'm.warehouse_id',
        'm.location_id',
        'l.code',
        'l.name',
        'm.item_id',
        'i.sku',
        'i.name',
        'm.batch_id',
        'b.batch_no',
        'b.expiry_date',
      )
      .orderByRaw('l.code ASC NULLS LAST')
      .orderBy('i.sku', 'asc')
      .orderByRaw('b.expiry_date ASC NULLS LAST');

    if (filters.location_id) {
      query.where('m.location_id', filters.location_id);
    } else if (filters.unassigned) {
      query.whereNull('m.location_id');
    }

    if (filters.item_id) {
      query.where('m.item_id', filters.item_id);
    }

    if (!filters.include_zero) {
      query.havingRaw('SUM(m.qty_signed) <> 0');
    }

    return (await query) as LocationBalanceRow[];
  }
}
