import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { applyBranchScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';

import type {
  PurchaseOrderLineRow,
  PurchaseOrderLineView,
  PurchaseOrderListFilters,
  PurchaseOrderListItem,
  PurchaseOrderRow,
} from './purchase-orders.types';

const APP = 'app';

type Db = Knex | Knex.Transaction;

export interface ItemCheckRow {
  id: string;
  sku: string;
  name: string;
  status: string;
  base_uom_id: string;
}

export interface WarehouseCheckRow {
  id: string;
  name: string;
  branch_id: string | null;
  status: string;
  is_system: boolean;
  archived_at: Date | null;
}

export interface SupplierCheckRow {
  id: string;
  code: string;
  name: string;
  status: 'active' | 'inactive' | 'blacklisted';
  payment_terms_days: number;
}

export interface OrderLineInsert {
  line_no: number;
  item_id: string;
  uom_id: string;
  qty_ordered: string;
  unit_price: string;
  tax_group_code: string | null;
  tax_rate: string;
  net_amount: string;
  tax_amount: string;
  line_total: string;
  notes: string | null;
  supplier_item_id: string | null;
  agreed_price: string | null;
  price_diff: string | null;
  price_source: 'agreed' | 'agreed_expired' | 'manual' | null;
}

const LIST_SELECT = [
  'o.*',
  's.code as supplier_code',
  's.name as supplier_name',
  'b.name as branch_name',
  'w.name as warehouse_name',
];

@Injectable()
export class PurchaseOrdersRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  get db(): Knex {
    return this.databaseService.getConnection();
  }

  transaction<T>(handler: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
    return this.db.transaction(handler);
  }

  /* ------------------------------ lookups ------------------------- */

  findItem(id: string, db: Db = this.db): Promise<ItemCheckRow | undefined> {
    return db<ItemCheckRow>('inv_items')
      .withSchema(APP)
      .select('id', 'sku', 'name', 'status', 'base_uom_id')
      .where({ id })
      .first();
  }

  findWarehouse(
    id: string,
    db: Db = this.db,
  ): Promise<WarehouseCheckRow | undefined> {
    return db<WarehouseCheckRow>('warehouses')
      .withSchema(APP)
      .select('id', 'name', 'branch_id', 'status', 'is_system', 'archived_at')
      .where({ id })
      .first();
  }

  findSupplier(
    id: string,
    db: Db = this.db,
  ): Promise<SupplierCheckRow | undefined> {
    return db<SupplierCheckRow>('pur_suppliers')
      .withSchema(APP)
      .select('id', 'code', 'name', 'status', 'payment_terms_days')
      .where({ id })
      .first();
  }

  async branchCurrency(
    branchId: string,
    db: Db = this.db,
  ): Promise<string | null> {
    const row = await db('branches')
      .withSchema(APP)
      .select('currency_code')
      .where({ id: branchId })
      .first<{ currency_code: string } | undefined>();

    return row?.currency_code ?? null;
  }

  async today(db: Db = this.db): Promise<string> {
    const result = await db.raw<{ rows: { d: string }[] }>(
      'SELECT current_date::text AS d',
    );

    return result.rows[0].d;
  }

  /* ------------------------------ orders -------------------------- */

  async insert(
    trx: Knex.Transaction,
    data: Record<string, unknown>,
  ): Promise<PurchaseOrderRow> {
    const [row] = await trx('pur_purchase_orders')
      .withSchema(APP)
      .insert(data)
      .returning<PurchaseOrderRow[]>('*');

    return row;
  }

  async update(
    trx: Knex.Transaction,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await trx('pur_purchase_orders')
      .withSchema(APP)
      .where({ id })
      .update({ ...data, updated_at: new Date() });
  }

  findById(
    id: string,
    db: Db = this.db,
  ): Promise<PurchaseOrderRow | undefined> {
    return db<PurchaseOrderRow>('pur_purchase_orders')
      .withSchema(APP)
      .where({ id })
      .first();
  }

  lockById(
    trx: Knex.Transaction,
    id: string,
  ): Promise<PurchaseOrderRow | undefined> {
    return trx<PurchaseOrderRow>('pur_purchase_orders')
      .withSchema(APP)
      .where({ id })
      .forUpdate()
      .first();
  }

  findView(id: string): Promise<PurchaseOrderListItem | undefined> {
    return this.db
      .from(`${APP}.pur_purchase_orders as o`)
      .join(`${APP}.pur_suppliers as s`, 's.id', 'o.supplier_id')
      .leftJoin(`${APP}.branches as b`, 'b.id', 'o.branch_id')
      .leftJoin(`${APP}.warehouses as w`, 'w.id', 'o.warehouse_id')
      .select<PurchaseOrderListItem[]>(LIST_SELECT)
      .where('o.id', id)
      .first();
  }

  private listQuery(
    filters: PurchaseOrderListFilters,
    scope: DataScope,
  ): Knex.QueryBuilder {
    const query = this.db
      .from(`${APP}.pur_purchase_orders as o`)
      .join(`${APP}.pur_suppliers as s`, 's.id', 'o.supplier_id');

    applyBranchScope(query, 'o.branch_id', scope);

    if (filters.status) void query.where('o.status', filters.status);
    if (filters.supplier_id)
      void query.where('o.supplier_id', filters.supplier_id);
    if (filters.branch_id) void query.where('o.branch_id', filters.branch_id);
    if (filters.warehouse_id) {
      void query.where('o.warehouse_id', filters.warehouse_id);
    }
    if (filters.from) void query.where('o.order_date', '>=', filters.from);
    if (filters.to) void query.where('o.order_date', '<=', filters.to);

    if (filters.overdue) {
      void query
        .whereIn('o.status', ['approved', 'sent', 'partially_received'])
        .whereNotNull('o.expected_date')
        .whereRaw('o.expected_date < current_date');
    }

    if (filters.search) {
      const like = `%${filters.search}%`;

      void query.where((builder) => {
        void builder
          .whereILike('o.po_number', like)
          .orWhereILike('s.name', like)
          .orWhereILike('s.code', like)
          .orWhereILike('o.supplier_reference', like);
      });
    }

    return query;
  }

  async list(
    filters: PurchaseOrderListFilters,
    scope: DataScope,
  ): Promise<{ items: PurchaseOrderListItem[]; total: number }> {
    const rows = await this.listQuery(filters, scope)
      .leftJoin(`${APP}.branches as b`, 'b.id', 'o.branch_id')
      .leftJoin(`${APP}.warehouses as w`, 'w.id', 'o.warehouse_id')
      .select<PurchaseOrderListItem[]>(LIST_SELECT)
      .orderBy('o.created_at', 'desc')
      .limit(filters.limit)
      .offset((filters.page - 1) * filters.limit);

    const count = await this.listQuery(filters, scope)
      .count<{ total: string }[]>({ total: 'o.id' })
      .first();

    return { items: rows, total: Number(count?.total ?? 0) };
  }

  /* ------------------------------ lines --------------------------- */

  findLines(id: string, db: Db = this.db): Promise<PurchaseOrderLineRow[]> {
    return db<PurchaseOrderLineRow>('pur_purchase_order_lines')
      .withSchema(APP)
      .where({ order_id: id })
      .orderBy('line_no', 'asc');
  }

  findLineViews(id: string): Promise<PurchaseOrderLineView[]> {
    return this.db
      .from(`${APP}.pur_purchase_order_lines as l`)
      .join(`${APP}.inv_items as i`, 'i.id', 'l.item_id')
      .join(`${APP}.uom_units as u`, 'u.id', 'l.uom_id')
      .select<PurchaseOrderLineView[]>([
        'l.*',
        'i.sku as item_sku',
        'i.name as item_name',
        'u.code as uom_code',
        'u.symbol as uom_symbol',
      ])
      .where('l.order_id', id)
      .orderBy('l.line_no', 'asc');
  }

  async replaceLines(
    trx: Knex.Transaction,
    orderId: string,
    lines: OrderLineInsert[],
  ): Promise<void> {
    await trx('pur_purchase_order_lines')
      .withSchema(APP)
      .where({ order_id: orderId })
      .delete();

    if (lines.length > 0) {
      await trx('pur_purchase_order_lines')
        .withSchema(APP)
        .insert(lines.map((line) => ({ ...line, order_id: orderId })));
    }
  }

  /* ------------------------------ blockers ------------------------ */

  async countLiveReceipts(
    trx: Knex.Transaction,
    orderId: string,
  ): Promise<number> {
    const row = await trx('pur_goods_receipts')
      .withSchema(APP)
      .where({ order_id: orderId })
      .whereIn('status', ['draft', 'posted'])
      .count<{ total: string }[]>({ total: 'id' })
      .first();

    return Number(row?.total ?? 0);
  }

  async countLiveInvoices(
    trx: Knex.Transaction,
    orderId: string,
  ): Promise<number> {
    const row = await trx('pur_invoices')
      .withSchema(APP)
      .where({ order_id: orderId })
      .whereNotIn('status', ['cancelled', 'reversed'])
      .count<{ total: string }[]>({ total: 'id' })
      .first();

    return Number(row?.total ?? 0);
  }
}
