import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { applyBranchScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';

import type {
  RfqAttachmentView,
  RfqLineRow,
  RfqLineView,
  RfqListFilters,
  RfqListItem,
  RfqQuoteLineView,
  RfqQuoteView,
  RfqRow,
  RfqSupplierView,
} from './rfqs.types';

const APP = 'app';

type Db = Knex | Knex.Transaction;

export interface RfqLineInsert {
  line_no: number;
  item_id: string;
  qty: string;
  uom_id: string;
  notes: string | null;
}

export interface QuoteLineInsert {
  rfq_line_id: string;
  unit_price: string;
  tax_group_code: string | null;
  lead_time_days: number | null;
}

const COUNTS = [
  `(SELECT COUNT(*)::int FROM ${APP}.pur_rfq_suppliers s WHERE s.rfq_id = r.id) AS supplier_count`,
  `(SELECT COUNT(*)::int FROM ${APP}.pur_rfq_quotes q WHERE q.rfq_id = r.id) AS quote_count`,
];

@Injectable()
export class RfqsRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  get db(): Knex {
    return this.databaseService.getConnection();
  }

  transaction<T>(handler: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
    return this.db.transaction(handler);
  }

  async insert(
    trx: Knex.Transaction,
    data: Record<string, unknown>,
  ): Promise<RfqRow> {
    const [row] = await trx('pur_rfqs')
      .withSchema(APP)
      .insert(data)
      .returning<RfqRow[]>('*');

    return row;
  }

  async update(
    trx: Knex.Transaction,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await trx('pur_rfqs')
      .withSchema(APP)
      .where({ id })
      .update({ ...data, updated_at: new Date() });
  }

  lockById(trx: Knex.Transaction, id: string): Promise<RfqRow | undefined> {
    return trx<RfqRow>('pur_rfqs')
      .withSchema(APP)
      .where({ id })
      .forUpdate()
      .first();
  }

  findView(id: string): Promise<RfqListItem | undefined> {
    return this.db
      .from(`${APP}.pur_rfqs as r`)
      .leftJoin(`${APP}.branches as b`, 'b.id', 'r.branch_id')
      .leftJoin(`${APP}.warehouses as w`, 'w.id', 'r.warehouse_id')
      .leftJoin(
        `${APP}.pur_purchase_orders as po`,
        'po.id',
        'r.awarded_order_id',
      )
      .select<RfqListItem[]>([
        'r.*',
        'b.name as branch_name',
        'w.name as warehouse_name',
        'po.po_number as awarded_order_number',
        ...COUNTS.map((sql) => this.db.raw(sql)),
      ])
      .where('r.id', id)
      .first();
  }

  private filtered(
    query: Knex.QueryBuilder,
    filters: RfqListFilters,
    scope: DataScope,
  ): Knex.QueryBuilder {
    applyBranchScope(query, 'r.branch_id', scope);

    if (filters.status) void query.where('r.status', filters.status);
    if (filters.branch_id) void query.where('r.branch_id', filters.branch_id);
    if (filters.search) {
      void query.whereILike('r.rfq_number', `%${filters.search}%`);
    }

    return query;
  }

  async list(
    filters: RfqListFilters,
    scope: DataScope,
  ): Promise<{ items: RfqListItem[]; total: number }> {
    const items = await this.filtered(
      this.db
        .from(`${APP}.pur_rfqs as r`)
        .leftJoin(`${APP}.branches as b`, 'b.id', 'r.branch_id')
        .leftJoin(`${APP}.warehouses as w`, 'w.id', 'r.warehouse_id')
        .leftJoin(
          `${APP}.pur_purchase_orders as po`,
          'po.id',
          'r.awarded_order_id',
        ),
      filters,
      scope,
    )
      .select<RfqListItem[]>([
        'r.*',
        'b.name as branch_name',
        'w.name as warehouse_name',
        'po.po_number as awarded_order_number',
        ...COUNTS.map((sql) => this.db.raw(sql)),
      ])
      .orderBy('r.created_at', 'desc')
      .limit(filters.limit)
      .offset((filters.page - 1) * filters.limit);

    const count = await this.filtered(
      this.db.from(`${APP}.pur_rfqs as r`),
      filters,
      scope,
    )
      .count<{ total: string }[]>({ total: 'r.id' })
      .first();

    return { items, total: Number(count?.total ?? 0) };
  }

  /* ------------------------------ lines / suppliers --------------- */

  /*
   * Tax group of the supplier's active agreement per item.
   */
  async findAgreedTaxGroups(
    db: Db,
    supplierId: string,
    itemIds: string[],
  ): Promise<Map<string, string>> {
    const rows = await db('pur_supplier_items')
      .withSchema(APP)
      .select<{ item_id: string; tax_group_code: string }[]>(
        'item_id',
        'tax_group_code',
      )
      .where({ supplier_id: supplierId, is_active: true })
      .whereIn('item_id', itemIds)
      .whereNotNull('tax_group_code')
      .orderBy('is_preferred', 'asc')
      .orderBy('id', 'asc');

    /* the preferred / latest row wins (later rows overwrite) */
    return new Map(rows.map((row) => [row.item_id, row.tax_group_code]));
  }

  findLines(id: string, db: Db = this.db): Promise<RfqLineRow[]> {
    return db<RfqLineRow>('pur_rfq_lines')
      .withSchema(APP)
      .where({ rfq_id: id })
      .orderBy('line_no', 'asc');
  }

  findLineViews(id: string): Promise<RfqLineView[]> {
    return this.db
      .from(`${APP}.pur_rfq_lines as l`)
      .join(`${APP}.inv_items as i`, 'i.id', 'l.item_id')
      .join(`${APP}.uom_units as u`, 'u.id', 'l.uom_id')
      .select<RfqLineView[]>([
        'l.*',
        'i.sku as item_sku',
        'i.name as item_name',
        'u.code as uom_code',
        'u.symbol as uom_symbol',
      ])
      .where('l.rfq_id', id)
      .orderBy('l.line_no', 'asc');
  }

  async replaceLines(
    trx: Knex.Transaction,
    rfqId: string,
    lines: RfqLineInsert[],
  ): Promise<void> {
    await trx('pur_rfq_lines')
      .withSchema(APP)
      .where({ rfq_id: rfqId })
      .delete();

    if (lines.length > 0) {
      await trx('pur_rfq_lines')
        .withSchema(APP)
        .insert(lines.map((line) => ({ ...line, rfq_id: rfqId })));
    }
  }

  async supplierIds(id: string, db: Db = this.db): Promise<string[]> {
    const rows = await db('pur_rfq_suppliers')
      .withSchema(APP)
      .select('supplier_id')
      .where({ rfq_id: id });

    return (rows as { supplier_id: string }[]).map((row) => row.supplier_id);
  }

  async replaceSuppliers(
    trx: Knex.Transaction,
    rfqId: string,
    supplierIds: string[],
  ): Promise<void> {
    await trx('pur_rfq_suppliers')
      .withSchema(APP)
      .where({ rfq_id: rfqId })
      .delete();

    if (supplierIds.length > 0) {
      await trx('pur_rfq_suppliers')
        .withSchema(APP)
        .insert(
          supplierIds.map((supplier_id) => ({ rfq_id: rfqId, supplier_id })),
        );
    }
  }

  async countAttachments(
    db: Db,
    rfqId: string,
    supplierId: string,
  ): Promise<number> {
    const row = await db('pur_rfq_attachments')
      .withSchema(APP)
      .where({ rfq_id: rfqId, supplier_id: supplierId })
      .count('id as count')
      .first<{ count: string } | undefined>();

    return Number(row?.count ?? 0);
  }

  findAttachments(
    id: string,
  ): Promise<(RfqAttachmentView & { supplier_id: string })[]> {
    return this.db('pur_rfq_attachments')
      .withSchema(APP)
      .select(
        'id',
        'supplier_id',
        'file_name',
        'size_bytes',
        'content_type',
        'uploaded_at',
      )
      .where({ rfq_id: id })
      .orderBy('uploaded_at', 'asc');
  }

  findSupplierViews(id: string): Promise<RfqSupplierView[]> {
    return this.db
      .from(`${APP}.pur_rfq_suppliers as rs`)
      .join(`${APP}.pur_suppliers as s`, 's.id', 'rs.supplier_id')
      .select<RfqSupplierView[]>([
        'rs.supplier_id',
        's.code',
        's.name',
        'rs.email_to',
        'rs.email_error',
        'rs.email_status',
        'rs.sent_at',
        'rs.viewed_at',
        'rs.responded_at',
        this.db.raw(
          `(SELECT q.quote_mode FROM ${APP}.pur_rfq_quotes q WHERE q.rfq_id = rs.rfq_id AND q.supplier_id = rs.supplier_id) AS quote_mode`,
        ),
        this.db.raw(
          `(SELECT q.total_amount FROM ${APP}.pur_rfq_quotes q WHERE q.rfq_id = rs.rfq_id AND q.supplier_id = rs.supplier_id) AS total_amount`,
        ),
        this.db.raw(
          `EXISTS (SELECT 1 FROM ${APP}.pur_rfq_quotes q WHERE q.rfq_id = rs.rfq_id AND q.supplier_id = rs.supplier_id) AS has_quote`,
        ),
      ])
      .where('rs.rfq_id', id)
      .orderBy('s.name', 'asc');
  }

  /* ------------------------------ quotes -------------------------- */

  async findQuotes(id: string, db: Db = this.db): Promise<RfqQuoteView[]> {
    const quotes = await db
      .from(`${APP}.pur_rfq_quotes as q`)
      .join(`${APP}.pur_suppliers as s`, 's.id', 'q.supplier_id')
      .select<Omit<RfqQuoteView, 'lines'>[]>([
        'q.id',
        'q.rfq_id',
        'q.supplier_id',
        's.name as supplier_name',
        'q.valid_until',
        'q.payment_terms_days',
        'q.notes',
        'q.subtotal',
        'q.quote_mode',
        'q.total_amount',
        'q.received_at',
      ])
      .where('q.rfq_id', id)
      .orderBy('q.received_at', 'asc');

    if (quotes.length === 0) return [];

    const lines = await db<RfqQuoteLineView & { quote_id: string }>(
      'pur_rfq_quote_lines',
    )
      .withSchema(APP)
      .whereIn(
        'quote_id',
        quotes.map((quote) => quote.id),
      );

    return quotes.map((quote) => ({
      ...quote,
      lines: lines
        .filter((line) => line.quote_id === quote.id)
        .map((line) => ({
          id: line.id,
          rfq_line_id: line.rfq_line_id,
          unit_price: line.unit_price,
          tax_group_code: line.tax_group_code,
          lead_time_days: line.lead_time_days,
          award_status: line.award_status,
          award_note: line.award_note,
          awarded_order_id: line.awarded_order_id,
        })),
    }));
  }

  async upsertQuote(
    trx: Knex.Transaction,
    rfqId: string,
    supplierId: string,
    data: Record<string, unknown>,
    lines: QuoteLineInsert[],
  ): Promise<string> {
    const existing = await trx('pur_rfq_quotes')
      .withSchema(APP)
      .select('id')
      .where({ rfq_id: rfqId, supplier_id: supplierId })
      .first<{ id: string } | undefined>();
    let quoteId: string;

    if (existing) {
      quoteId = existing.id;
      await trx('pur_rfq_quotes')
        .withSchema(APP)
        .where({ id: quoteId })
        .update({ ...data, received_at: new Date() });
      await trx('pur_rfq_quote_lines')
        .withSchema(APP)
        .where({ quote_id: quoteId })
        .delete();
    } else {
      const [row] = await trx('pur_rfq_quotes')
        .withSchema(APP)
        .insert({ rfq_id: rfqId, supplier_id: supplierId, ...data })
        .returning<{ id: string }[]>('id');

      quoteId = row.id;
    }

    if (lines.length > 0) {
      await trx('pur_rfq_quote_lines')
        .withSchema(APP)
        .insert(lines.map((line) => ({ ...line, quote_id: quoteId })));
    }

    return quoteId;
  }

  async quoteBelongsTo(
    trx: Knex.Transaction,
    quoteId: string,
    rfqId: string,
  ): Promise<boolean> {
    const row = await trx<{ id: string; rfq_id: string }>('pur_rfq_quotes')
      .withSchema(APP)
      .select('id')
      .where({ id: quoteId, rfq_id: rfqId })
      .first();

    return Boolean(row);
  }

  async markRequestConverted(
    trx: Knex.Transaction,
    requestId: string,
    orderId: string,
  ): Promise<void> {
    await trx('pur_purchase_requests')
      .withSchema(APP)
      .whereIn('status', ['approved', 'partially_converted'])
      .where({ id: requestId })
      .update({
        status: 'converted',
        converted_order_id: orderId,
        updated_at: new Date(),
      });
  }

  async requestExists(id: string, db: Db = this.db): Promise<boolean> {
    const row = await db<{ id: string }>('pur_purchase_requests')
      .withSchema(APP)
      .select('id')
      .where({ id })
      .first();

    return Boolean(row);
  }

  async today(db: Db = this.db): Promise<string> {
    const result = await db.raw<{ rows: { d: string }[] }>(
      'SELECT current_date::text AS d',
    );

    return result.rows[0].d;
  }
}
