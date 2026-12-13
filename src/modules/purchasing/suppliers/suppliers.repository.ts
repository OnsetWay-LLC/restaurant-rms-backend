import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';

import type {
  CountRow,
  Supplier,
  SupplierListFilters,
  SupplierView,
} from './suppliers.types';

const APP_SCHEMA = 'app';
const TABLE_NAME = 'pur_suppliers';

interface MaxCodeRow {
  max_no: number | null;
}

@Injectable()
export class SuppliersRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  transaction<T>(handler: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
    return this.databaseService.getConnection().transaction(handler);
  }

  /*
   * SUP-0001, SUP-0002… serialized with an advisory lock.
   */
  async nextCode(trx: Knex.Transaction): Promise<string> {
    await trx.raw(
      "SELECT pg_advisory_xact_lock(hashtext('pur_supplier_code'))",
    );

    const result = await trx.raw<{ rows: MaxCodeRow[] }>(`
      SELECT MAX(SUBSTRING(code FROM 5)::integer) AS max_no
        FROM ${APP_SCHEMA}.${TABLE_NAME}
       WHERE code ~ '^SUP-[0-9]+$'
    `);

    const next = Number(result.rows[0]?.max_no ?? 0) + 1;

    return `SUP-${String(next).padStart(4, '0')}`;
  }

  async insert(
    trx: Knex.Transaction,
    data: Record<string, unknown>,
  ): Promise<Supplier> {
    const [row] = await trx(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .insert(data)
      .returning<Supplier[]>('*');

    if (!row) {
      throw new Error('Failed to create supplier.');
    }

    return row;
  }

  async update(
    trx: Knex.Transaction,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await trx(TABLE_NAME).withSchema(APP_SCHEMA).where({ id }).update(data);
  }

  async deleteSupplyLinks(trx: Knex.Transaction, id: string): Promise<void> {
    await trx('warehouse_supply_links')
      .withSchema(APP_SCHEMA)
      .where({ source_supplier_id: id })
      .del();
  }

  lockById(trx: Knex.Transaction, id: string): Promise<Supplier | undefined> {
    return trx<Supplier>(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({ id })
      .forUpdate()
      .first();
  }

  async findViewById(id: string): Promise<SupplierView | undefined> {
    const rows = (await this.viewQuery()
      .where('s.id', id)
      .limit(1)) as SupplierView[];

    return rows[0];
  }

  async findMany(filters: SupplierListFilters): Promise<SupplierView[]> {
    const query = this.viewQuery();

    this.applyFilters(query, filters);

    return (await query
      .orderBy('s.code', 'asc')
      .limit(filters.limit)
      .offset(filters.offset)) as SupplierView[];
  }

  async count(filters: SupplierListFilters): Promise<number> {
    const query = this.databaseService.getConnection()(
      `${APP_SCHEMA}.${TABLE_NAME} as s`,
    );

    this.applyFilters(query, filters);

    const rows = await query.count<CountRow[]>('* as count');

    return Number(rows[0]?.count ?? 0);
  }

  /* A11: another live supplier with the same tax number or name. */
  async findLiveClash(
    supplier: Supplier,
  ): Promise<{ id: string; by: 'tax' | 'name' } | undefined> {
    const knex = this.databaseService.getConnection();

    if (supplier.tax_registration_no) {
      const byTax = await knex<{ id: string }>(TABLE_NAME)
        .withSchema(APP_SCHEMA)
        .select('id')
        .whereNull('archived_at')
        .whereNot('id', supplier.id)
        .where('tax_registration_no', supplier.tax_registration_no)
        .first();

      if (byTax) return { id: byTax.id, by: 'tax' };
    }

    const byName = await knex<{ id: string }>(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .select('id')
      .whereNull('archived_at')
      .whereNot('id', supplier.id)
      .whereRaw('lower(name) = lower(?)', [supplier.name])
      .first();

    return byName ? { id: byName.id, by: 'name' } : undefined;
  }

  private viewQuery(): Knex.QueryBuilder {
    return this.databaseService
      .getConnection()(`${APP_SCHEMA}.${TABLE_NAME} as s`)
      .leftJoin(
        `${APP_SCHEMA}.acc_accounts as a`,
        'a.id',
        's.payable_account_id',
      )
      .select(
        's.*',
        'a.code as payable_account_code',
        'a.name as payable_account_name',
      );
  }

  private applyFilters(
    query: Knex.QueryBuilder,
    filters: SupplierListFilters,
  ): void {
    if (filters.status === 'archived') {
      query.whereNotNull('s.archived_at');
    } else if (filters.status === 'all') {
      /* no archived filter, no status filter */
    } else {
      query.whereNull('s.archived_at');

      if (filters.status) {
        query.where('s.status', filters.status);
      }
    }

    if (filters.search) {
      const pattern = `%${filters.search.replace(/[\\%_]/g, '\\$&')}%`;

      query.where((builder) => {
        builder
          .whereRaw('s.code ILIKE ?', [pattern])
          .orWhereRaw('s.name ILIKE ?', [pattern])
          .orWhereRaw('s.phone ILIKE ?', [pattern])
          .orWhereRaw('s.tax_registration_no ILIKE ?', [pattern]);
      });
    }
  }
}
