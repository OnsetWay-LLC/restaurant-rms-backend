import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';

import type {
  GoodsReceiptLineRow,
  GoodsReceiptLineView,
  GoodsReceiptRow,
  GoodsReceiptView,
  PreparedReceiptLine,
  ReceiptListFilters,
  ReceiptOrderLineRow,
  ReceiptOrderRow,
  ReceiptSupplierRow,
  ReceiptWarehouseRow,
} from './goods-receipts.types';

const APP = 'app';

type Db = Knex | Knex.Transaction;

interface CountRow {
  count: string;
}

interface MovementIdRow {
  id: string;
}

const VIEW_SELECT = `
  r.*,
  r.receipt_date::text AS receipt_date,
  s.code AS supplier_code,
  s.name AS supplier_name,
  w.name AS warehouse_name,
  o.po_number AS order_number,
  COALESCE((SELECT SUM(l.total_cost) FROM ${APP}.pur_goods_receipt_lines l
             WHERE l.receipt_id = r.id), 0)::text AS total_cost
`;

const VIEW_FROM = `
  FROM ${APP}.pur_goods_receipts r
  JOIN ${APP}.pur_suppliers s ON s.id = r.supplier_id
  JOIN ${APP}.warehouses w ON w.id = r.warehouse_id
  LEFT JOIN ${APP}.pur_purchase_orders o ON o.id = r.order_id
`;

@Injectable()
export class GoodsReceiptsRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  get db(): Knex {
    return this.databaseService.getConnection();
  }

  transaction<T>(handler: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
    return this.db.transaction(handler);
  }

  /* ------------------------------ lookups --------------------------- */

  findSupplier(
    id: string,
    db: Db = this.db,
  ): Promise<ReceiptSupplierRow | undefined> {
    return db<ReceiptSupplierRow>('pur_suppliers')
      .withSchema(APP)
      .select('id', 'name', 'status', 'blacklist_reason', 'payment_terms_days')
      .where({ id })
      .first();
  }

  findWarehouse(
    id: string,
    db: Db = this.db,
  ): Promise<ReceiptWarehouseRow | undefined> {
    return db<ReceiptWarehouseRow>('warehouses')
      .withSchema(APP)
      .select('id', 'name', 'branch_id', 'status', 'is_system')
      .where({ id })
      .first();
  }

  findOrder(
    id: string,
    db: Db = this.db,
  ): Promise<ReceiptOrderRow | undefined> {
    return db<ReceiptOrderRow>('pur_purchase_orders')
      .withSchema(APP)
      .select(
        'id',
        'po_number',
        'supplier_id',
        'branch_id',
        'warehouse_id',
        'status',
      )
      .where({ id })
      .first();
  }

  lockOrder(
    trx: Knex.Transaction,
    id: string,
  ): Promise<ReceiptOrderRow | undefined> {
    return trx<ReceiptOrderRow>('pur_purchase_orders')
      .withSchema(APP)
      .select(
        'id',
        'po_number',
        'supplier_id',
        'branch_id',
        'warehouse_id',
        'status',
      )
      .where({ id })
      .forUpdate()
      .first();
  }

  findOrderLines(
    orderId: string,
    db: Db = this.db,
    lock = false,
  ): Promise<ReceiptOrderLineRow[]> {
    const query = db<ReceiptOrderLineRow>('pur_purchase_order_lines')
      .withSchema(APP)
      .select(
        'id',
        'order_id',
        'line_no',
        'item_id',
        'uom_id',
        'qty_ordered',
        'qty_received',
        'unit_price',
        'tax_group_code',
        'tax_rate',
      )
      .where({ order_id: orderId })
      .orderBy('line_no', 'asc');

    return lock ? query.forUpdate() : query;
  }

  async findLocationWarehouse(
    id: string,
    db: Db = this.db,
  ): Promise<string | undefined> {
    const row = await db('whs_locations')
      .withSchema(APP)
      .select('warehouse_id')
      .where({ id })
      .first<{ warehouse_id: string } | undefined>();

    return row?.warehouse_id;
  }

  /* ------------------------------ receipts -------------------------- */

  findById(id: string, db: Db = this.db): Promise<GoodsReceiptRow | undefined> {
    return db<GoodsReceiptRow>('pur_goods_receipts')
      .withSchema(APP)
      .select('*', db.raw('receipt_date::text AS receipt_date'))
      .where({ id })
      .first();
  }

  lockById(
    trx: Knex.Transaction,
    id: string,
  ): Promise<GoodsReceiptRow | undefined> {
    return trx<GoodsReceiptRow>('pur_goods_receipts')
      .withSchema(APP)
      .select('*', trx.raw('receipt_date::text AS receipt_date'))
      .where({ id })
      .forUpdate()
      .first();
  }

  async findView(id: string): Promise<GoodsReceiptView | undefined> {
    const result = await this.db.raw<{ rows: GoodsReceiptView[] }>(
      `SELECT ${VIEW_SELECT} ${VIEW_FROM} WHERE r.id = ?`,
      [id],
    );

    return result.rows[0];
  }

  async list(
    filters: ReceiptListFilters,
  ): Promise<{ rows: GoodsReceiptView[]; total: number }> {
    const where: string[] = [];
    const params: Knex.RawBinding[] = [];

    if (filters.status) {
      where.push('r.status = ?');
      params.push(filters.status);
    }
    if (filters.supplier_id) {
      where.push('r.supplier_id = ?');
      params.push(filters.supplier_id);
    }
    if (filters.order_id) {
      where.push('r.order_id = ?');
      params.push(filters.order_id);
    }
    if (filters.warehouse_id) {
      where.push('r.warehouse_id = ?');
      params.push(filters.warehouse_id);
    }
    if (filters.from) {
      where.push('r.receipt_date >= ?');
      params.push(filters.from);
    }
    if (filters.to) {
      where.push('r.receipt_date <= ?');
      params.push(filters.to);
    }
    if (filters.search) {
      where.push(
        `(r.grn_number ILIKE ? OR r.delivery_note_no ILIKE ? OR s.name ILIKE ?)`,
      );
      const like = `%${filters.search}%`;
      params.push(like, like, like);
    }

    const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const count = await this.db.raw<{ rows: CountRow[] }>(
      `SELECT COUNT(*)::text AS count ${VIEW_FROM} ${clause}`,
      params,
    );
    const rows = await this.db.raw<{ rows: GoodsReceiptView[] }>(
      `SELECT ${VIEW_SELECT} ${VIEW_FROM} ${clause}
        ORDER BY r.created_at DESC, r.id DESC LIMIT ? OFFSET ?`,
      [...params, filters.limit, filters.offset],
    );

    return { rows: rows.rows, total: Number(count.rows[0]?.count ?? 0) };
  }

  async insert(
    trx: Knex.Transaction,
    data: Record<string, unknown>,
  ): Promise<GoodsReceiptRow> {
    const rows = await trx<GoodsReceiptRow>('pur_goods_receipts')
      .withSchema(APP)
      .insert(data)
      .returning('*');

    return rows[0];
  }

  async update(
    trx: Knex.Transaction,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await trx('pur_goods_receipts').withSchema(APP).where({ id }).update(data);
  }

  async rejectReasonExists(code: string): Promise<boolean> {
    const row = await this.db('pur_reject_reasons')
      .withSchema(APP)
      .select('code')
      .where({ code, is_active: true })
      .first<{ code: string } | undefined>();

    return Boolean(row);
  }

  async listRejectReasons(): Promise<
    {
      code: string;
      name_en: string;
      name_ar: string;
      names: Record<string, string>;
    }[]
  > {
    const rows = await this.db('pur_reject_reasons')
      .withSchema(APP)
      .select<
        {
          code: string;
          name_en: string;
          name_ar: string;
          names: Record<string, string> | null;
        }[]
      >('code', 'name_en', 'name_ar', 'names')
      .where({ is_active: true })
      .orderBy('name_en', 'asc');

    /* names: the 9 menu languages; missing ones fall back to English */
    return rows.map((r) => {
      const extra = r.names ?? {};
      const names: Record<string, string> = {};

      for (const l of ['ar', 'en', 'de', 'es', 'fr', 'it', 'pt', 'tr', 'zh']) {
        names[l] =
          l === 'ar' ? (extra.ar ?? r.name_ar) : (extra[l] ?? r.name_en);
      }

      return { ...r, names };
    });
  }

  /* ------------------------------ lines ----------------------------- */

  findLines(
    receiptId: string,
    db: Db = this.db,
  ): Promise<GoodsReceiptLineRow[]> {
    return db<GoodsReceiptLineRow>('pur_goods_receipt_lines')
      .withSchema(APP)
      .select('*', db.raw('expiry_date::text AS expiry_date'))
      .where({ receipt_id: receiptId })
      .orderBy('line_no', 'asc');
  }

  async findLineViews(receiptId: string): Promise<GoodsReceiptLineView[]> {
    const result = await this.db.raw<{ rows: GoodsReceiptLineView[] }>(
      `SELECT l.*, l.expiry_date::text AS expiry_date,
              i.sku AS item_sku, i.name AS item_name, u.code AS uom_code
         FROM ${APP}.pur_goods_receipt_lines l
         JOIN ${APP}.inv_items i ON i.id = l.item_id
         JOIN ${APP}.uom_units u ON u.id = l.uom_id
        WHERE l.receipt_id = ?
        ORDER BY l.line_no`,
      [receiptId],
    );

    return result.rows;
  }

  /* the journal entries posted for the stock movements of a receipt */
  async findJournalEntries(
    receiptId: string,
  ): Promise<{ id: string; entry_number: string; status: string }[]> {
    const result = await this.db.raw<{
      rows: { id: string; entry_number: string; status: string }[];
    }>(
      `SELECT DISTINCT e.id, e.entry_number, e.status
         FROM ${APP}.acc_journal_entries e
         JOIN ${APP}.inv_stock_movements m
           ON m.movement_group_id::text = e.source_event_id::text
         JOIN ${APP}.pur_goods_receipt_lines l
           ON l.movement_group_id = COALESCE(
                (SELECT o.movement_group_id
                   FROM ${APP}.inv_stock_movements o
                  WHERE o.id = m.reversed_movement_id),
                m.movement_group_id)
        WHERE e.source_module = 'INV'
          AND l.receipt_id = ?
        ORDER BY e.entry_number`,
      [receiptId],
    );

    return result.rows;
  }

  async replaceLines(
    trx: Knex.Transaction,
    receiptId: string,
    lines: PreparedReceiptLine[],
  ): Promise<void> {
    await trx('pur_goods_receipt_lines')
      .withSchema(APP)
      .where({ receipt_id: receiptId })
      .del();

    if (lines.length === 0) return;

    await trx('pur_goods_receipt_lines')
      .withSchema(APP)
      .insert(
        lines.map((line, index) => ({
          ...line,
          receipt_id: receiptId,
          line_no: index + 1,
        })),
      );
  }

  async updateLine(
    trx: Knex.Transaction,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await trx('pur_goods_receipt_lines')
      .withSchema(APP)
      .where({ id })
      .update(data);
  }

  /* ------------------------------ order lines ----------------------- */

  async addOrderLineReceived(
    trx: Knex.Transaction,
    orderLineId: string,
    delta: string,
  ): Promise<void> {
    await trx.raw(
      `UPDATE ${APP}.pur_purchase_order_lines
          SET qty_received = GREATEST(qty_received + ?::numeric, 0)
        WHERE id = ?`,
      [delta, orderLineId],
    );
  }

  /*
   * Quantities of an order still open for a receipt: ordered − received
   * by the posted receipts − received by drafts are NOT subtracted (a
   * draft can still be edited or cancelled).
   */
  openOrderLines(orderId: string): Promise<ReceiptOrderLineRow[]> {
    return this.findOrderLines(orderId);
  }

  /* ------------------------------ movements ------------------------- */

  async findMovementIds(
    trx: Knex.Transaction,
    groupId: string,
  ): Promise<string[]> {
    const rows = await trx<MovementIdRow>('inv_stock_movements')
      .withSchema(APP)
      .select('id')
      .where('movement_group_id', groupId)
      .whereNull('reversed_movement_id')
      .orderBy('created_at', 'asc');

    return rows.map((row) => row.id);
  }
}
