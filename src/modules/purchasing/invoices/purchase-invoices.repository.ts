import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';

import type {
  InvoiceAccountRow,
  InvoiceListFilters,
  InvoiceMatchResultView,
  InvoiceOrderLineRow,
  InvoicePaymentView,
  InvoiceReceiptLineRow,
  InvoiceSupplierRow,
  MatchOutcome,
  PreparedInvoiceLine,
  PurchaseInvoiceLineRow,
  PurchaseInvoiceLineView,
  PurchaseInvoiceRow,
  PurchaseInvoiceView,
} from './purchase-invoices.types';

const APP = 'app';

type Db = Knex | Knex.Transaction;

interface CountRow {
  count: string;
}

interface OrderRefRow {
  id: string;
  po_number: string;
  supplier_id: string;
  branch_id: string;
  payment_terms_days: number;
}

/* derived from the amounts and the due date */
const PAYMENT_STATUS = `
  CASE
    WHEN i.total > 0 AND i.paid_amount + i.credited_amount >= i.total THEN 'paid'
    WHEN i.status = 'posted' AND i.due_date < CURRENT_DATE AND i.paid_amount + i.credited_amount < i.total THEN 'overdue'
    WHEN i.paid_amount + i.credited_amount > 0 THEN 'partially_paid'
    ELSE 'unpaid'
  END
`;

const VIEW_SELECT = `
  i.*,
  i.invoice_date::text AS invoice_date,
  i.due_date::text AS due_date,
  s.code AS supplier_code,
  s.name AS supplier_name,
  o.po_number AS order_number,
  COALESCE((SELECT json_agg(json_build_object('id', po.id, 'po_number', po.po_number) ORDER BY po.po_number)
              FROM ${APP}.pur_invoice_orders io
              JOIN ${APP}.pur_purchase_orders po ON po.id = io.order_id
             WHERE io.invoice_id = i.id), '[]'::json) AS orders,
  (CASE WHEN i.status = 'reversed' THEN 0 ELSE i.total - i.paid_amount - i.credited_amount END)::text AS balance,
  ${PAYMENT_STATUS} AS payment_status
`;

const VIEW_FROM = `
  FROM ${APP}.pur_invoices i
  JOIN ${APP}.pur_suppliers s ON s.id = i.supplier_id
  LEFT JOIN ${APP}.pur_purchase_orders o ON o.id = i.order_id
`;

const RECEIPT_LINE_SELECT = `
  l.id, l.receipt_id, r.grn_number AS receipt_number, r.status AS receipt_status,
  r.branch_id AS receipt_branch_id, r.warehouse_id AS receipt_warehouse_id,
  r.supplier_id, r.order_id, l.order_line_id,
  l.item_id, l.uom_id, l.qty_received::text, l.qty_returned::text,
  l.qty_invoiced::text, l.unit_cost::text, l.tax_group_code, l.tax_rate::text
`;

@Injectable()
export class PurchaseInvoicesRepository {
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
  ): Promise<InvoiceSupplierRow | undefined> {
    return db<InvoiceSupplierRow>('pur_suppliers')
      .withSchema(APP)
      .select(
        'id',
        'name',
        'status',
        'payable_account_id',
        'payment_terms_days',
      )
      .where({ id })
      .first();
  }

  findOrder(id: string, db: Db = this.db): Promise<OrderRefRow | undefined> {
    return db<OrderRefRow>('pur_purchase_orders')
      .withSchema(APP)
      .select(
        'id',
        'po_number',
        'supplier_id',
        'branch_id',
        'payment_terms_days',
      )
      .where({ id })
      .first();
  }

  findAccount(
    id: string,
    db: Db = this.db,
  ): Promise<InvoiceAccountRow | undefined> {
    return db<InvoiceAccountRow>('acc_accounts')
      .withSchema(APP)
      .select(
        'id',
        'book_branch_id',
        'is_postable',
        'is_active',
        'account_type',
      )
      .where({ id })
      .first();
  }

  async findReceiptLines(
    ids: string[],
    db: Db = this.db,
    lock = false,
  ): Promise<InvoiceReceiptLineRow[]> {
    if (ids.length === 0) return [];

    const result = await db.raw<{ rows: InvoiceReceiptLineRow[] }>(
      `SELECT ${RECEIPT_LINE_SELECT}
         FROM ${APP}.pur_goods_receipt_lines l
         JOIN ${APP}.pur_goods_receipts r ON r.id = l.receipt_id
        WHERE l.id IN (${ids.map(() => '?').join(', ')})
        ${lock ? `FOR UPDATE OF l` : ''}`,
      ids,
    );

    return result.rows;
  }

  /* lines of posted receipts that still have quantity to invoice */
  async openReceiptLines(
    by: { receiptId?: string; orderId?: string },
    db: Db = this.db,
  ): Promise<InvoiceReceiptLineRow[]> {
    const result = await db.raw<{ rows: InvoiceReceiptLineRow[] }>(
      `SELECT ${RECEIPT_LINE_SELECT}
         FROM ${APP}.pur_goods_receipt_lines l
         JOIN ${APP}.pur_goods_receipts r ON r.id = l.receipt_id
        WHERE r.status = 'posted'
          AND ${by.receiptId ? 'r.id = ?' : 'r.order_id = ?'}
          AND l.qty_received - l.qty_returned - l.qty_invoiced > 0
        ORDER BY r.receipt_date, r.grn_number, l.line_no`,
      [by.receiptId ?? by.orderId ?? ''],
    );

    return result.rows;
  }

  async findOrderLines(
    ids: string[],
    db: Db = this.db,
    lock = false,
  ): Promise<InvoiceOrderLineRow[]> {
    if (ids.length === 0) return [];

    const result = await db.raw<{ rows: InvoiceOrderLineRow[] }>(
      `SELECT id, order_id, line_no, qty_ordered::text, qty_received::text,
              qty_invoiced::text, unit_price::text
         FROM ${APP}.pur_purchase_order_lines
        WHERE id IN (${ids.map(() => '?').join(', ')})
        ${lock ? 'FOR UPDATE' : ''}`,
      ids,
    );

    return result.rows;
  }

  async addReceiptLineInvoiced(
    trx: Knex.Transaction,
    id: string,
    delta: string,
  ): Promise<void> {
    await trx.raw(
      `UPDATE ${APP}.pur_goods_receipt_lines
          SET qty_invoiced = GREATEST(qty_invoiced + ?::numeric, 0) WHERE id = ?`,
      [delta, id],
    );
  }

  async addOrderLineInvoiced(
    trx: Knex.Transaction,
    id: string,
    delta: string,
  ): Promise<void> {
    await trx.raw(
      `UPDATE ${APP}.pur_purchase_order_lines
          SET qty_invoiced = GREATEST(qty_invoiced + ?::numeric, 0) WHERE id = ?`,
      [delta, id],
    );
  }

  /* ------------------------------ invoices -------------------------- */

  findById(
    id: string,
    db: Db = this.db,
  ): Promise<PurchaseInvoiceRow | undefined> {
    return db<PurchaseInvoiceRow>('pur_invoices')
      .withSchema(APP)
      .select(
        '*',
        db.raw('invoice_date::text AS invoice_date'),
        db.raw('due_date::text AS due_date'),
      )
      .where({ id })
      .first();
  }

  lockById(
    trx: Knex.Transaction,
    id: string,
  ): Promise<PurchaseInvoiceRow | undefined> {
    return trx<PurchaseInvoiceRow>('pur_invoices')
      .withSchema(APP)
      .select(
        '*',
        trx.raw('invoice_date::text AS invoice_date'),
        trx.raw('due_date::text AS due_date'),
      )
      .where({ id })
      .forUpdate()
      .first();
  }

  async findView(id: string): Promise<PurchaseInvoiceView | undefined> {
    const result = await this.db.raw<{ rows: PurchaseInvoiceView[] }>(
      `SELECT ${VIEW_SELECT} ${VIEW_FROM} WHERE i.id = ?`,
      [id],
    );

    return result.rows[0];
  }

  async list(
    filters: InvoiceListFilters,
  ): Promise<{ rows: PurchaseInvoiceView[]; total: number }> {
    const where: string[] = [];
    const params: Knex.RawBinding[] = [];

    if (filters.status) {
      where.push('i.status = ?');
      params.push(filters.status);
    }
    if (filters.supplier_id) {
      where.push('i.supplier_id = ?');
      params.push(filters.supplier_id);
    }
    if (filters.match_status) {
      where.push('i.match_status = ?');
      params.push(filters.match_status);
    }
    if (filters.payment_status) {
      where.push(`(${PAYMENT_STATUS}) = ?`);
      params.push(filters.payment_status);
    }
    if (filters.due_from) {
      where.push('i.due_date >= ?');
      params.push(filters.due_from);
    }
    if (filters.due_to) {
      where.push('i.due_date <= ?');
      params.push(filters.due_to);
    }
    if (filters.search) {
      where.push(
        '(i.invoice_number ILIKE ? OR i.supplier_invoice_no ILIKE ? OR s.name ILIKE ?)',
      );
      const like = `%${filters.search}%`;
      params.push(like, like, like);
    }

    const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const count = await this.db.raw<{ rows: CountRow[] }>(
      `SELECT COUNT(*)::text AS count ${VIEW_FROM} ${clause}`,
      params,
    );
    const rows = await this.db.raw<{ rows: PurchaseInvoiceView[] }>(
      `SELECT ${VIEW_SELECT} ${VIEW_FROM} ${clause}
        ORDER BY i.created_at DESC, i.id DESC LIMIT ? OFFSET ?`,
      [...params, filters.limit, filters.offset],
    );

    return { rows: rows.rows, total: Number(count.rows[0]?.count ?? 0) };
  }

  async insert(
    trx: Knex.Transaction,
    data: Record<string, unknown>,
  ): Promise<PurchaseInvoiceRow> {
    const rows = await trx<PurchaseInvoiceRow>('pur_invoices')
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
    await trx('pur_invoices').withSchema(APP).where({ id }).update(data);
  }

  /* ------------------------------ lines ----------------------------- */

  findLines(
    invoiceId: string,
    db: Db = this.db,
  ): Promise<PurchaseInvoiceLineRow[]> {
    return db<PurchaseInvoiceLineRow>('pur_invoice_lines')
      .withSchema(APP)
      .select('*')
      .where({ invoice_id: invoiceId })
      .orderBy('line_no', 'asc');
  }

  async findLineViews(invoiceId: string): Promise<PurchaseInvoiceLineView[]> {
    const result = await this.db.raw<{ rows: PurchaseInvoiceLineView[] }>(
      `SELECT l.*, i.sku AS item_sku, i.name AS item_name, u.code AS uom_code,
              a.code AS expense_account_code, a.name AS expense_account_name,
              r.grn_number AS receipt_number
         FROM ${APP}.pur_invoice_lines l
         LEFT JOIN ${APP}.inv_items i ON i.id = l.item_id
         LEFT JOIN ${APP}.uom_units u ON u.id = l.uom_id
         LEFT JOIN ${APP}.acc_accounts a ON a.id = l.expense_account_id
         LEFT JOIN ${APP}.pur_goods_receipt_lines rl ON rl.id = l.receipt_line_id
         LEFT JOIN ${APP}.pur_goods_receipts r ON r.id = rl.receipt_id
        WHERE l.invoice_id = ?
        ORDER BY l.line_no`,
      [invoiceId],
    );

    return result.rows;
  }

  async replaceLines(
    trx: Knex.Transaction,
    invoiceId: string,
    lines: PreparedInvoiceLine[],
  ): Promise<void> {
    await trx('pur_invoice_lines')
      .withSchema(APP)
      .where({ invoice_id: invoiceId })
      .del();

    if (lines.length === 0) return;

    await trx('pur_invoice_lines')
      .withSchema(APP)
      .insert(
        lines.map((line, index) => ({
          ...line,
          invoice_id: invoiceId,
          line_no: index + 1,
        })),
      );
  }

  async updateLine(
    trx: Knex.Transaction,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await trx('pur_invoice_lines').withSchema(APP).where({ id }).update(data);
  }

  /* ------------------------------ match ----------------------------- */

  async replaceInvoiceOrders(
    trx: Knex.Transaction,
    invoiceId: string,
    orderIds: string[],
  ): Promise<void> {
    await trx('pur_invoice_orders')
      .withSchema(APP)
      .where({ invoice_id: invoiceId })
      .del();

    if (orderIds.length > 0) {
      await trx('pur_invoice_orders')
        .withSchema(APP)
        .insert(
          orderIds.map((order_id) => ({ invoice_id: invoiceId, order_id })),
        );
    }
  }

  async replaceMatchResults(
    trx: Knex.Transaction,
    invoiceId: string,
    outcome: MatchOutcome,
  ): Promise<void> {
    await trx('pur_match_results')
      .withSchema(APP)
      .where({ invoice_id: invoiceId })
      .del();

    if (outcome.results.length === 0) return;

    await trx('pur_match_results')
      .withSchema(APP)
      .insert(
        outcome.results.map((result) => ({ ...result, invoice_id: invoiceId })),
      );
  }

  async findMatchResults(invoiceId: string): Promise<InvoiceMatchResultView[]> {
    const result = await this.db.raw<{ rows: InvoiceMatchResultView[] }>(
      `SELECT m.id, m.invoice_line_id, l.line_no, i.sku AS item_sku, i.name AS item_name,
              m.order_line_id, m.receipt_line_id,
              m.qty_ordered::text, m.qty_received::text, m.qty_invoiced_before::text,
              m.qty_invoice::text, m.order_price::text, m.receipt_cost::text,
              m.invoice_price::text, m.qty_variance::text, m.price_variance_pct::text,
              m.status, m.message, m.checked_at
         FROM ${APP}.pur_match_results m
         JOIN ${APP}.pur_invoice_lines l ON l.id = m.invoice_line_id
         LEFT JOIN ${APP}.inv_items i ON i.id = l.item_id
        WHERE m.invoice_id = ?
        ORDER BY l.line_no`,
      [invoiceId],
    );

    return result.rows;
  }

  /* ------------------------------ payments -------------------------- */

  async findPayments(invoiceId: string): Promise<InvoicePaymentView[]> {
    const result = await this.db.raw<{ rows: InvoicePaymentView[] }>(
      `SELECT p.id, p.cash_voucher_id, v.voucher_number, v.voucher_date::text AS voucher_date,
              p.amount::text, (p.voided_at IS NOT NULL) AS voided, p.voided_at, p.created_at,
              v.payment_method, v.reference,
              CASE WHEN a.id IS NULL THEN NULL
                   ELSE json_build_object('id', a.id, 'code', a.code, 'name', a.name) END AS cash_account
         FROM ${APP}.pur_invoice_payments p
         JOIN ${APP}.acc_cash_vouchers v ON v.id = p.cash_voucher_id
         LEFT JOIN ${APP}.acc_accounts a ON a.id = v.cash_account_id
        WHERE p.invoice_id = ?
        ORDER BY p.created_at ASC`,
      [invoiceId],
    );

    return result.rows;
  }

  async countLivePayments(
    trx: Knex.Transaction,
    invoiceId: string,
  ): Promise<number> {
    const rows = await trx('pur_invoice_payments')
      .withSchema(APP)
      .where({ invoice_id: invoiceId })
      .whereNull('voided_at')
      .count<{ count: string }[]>({ count: '*' });

    return Number(rows[0]?.count ?? 0);
  }
}
