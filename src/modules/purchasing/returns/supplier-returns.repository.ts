import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { applyBranchScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';

import type { ListSupplierReturnsQueryDto } from './dto/list-supplier-returns-query.dto';
import type {
  ReceiptHeaderRow,
  ReceiptLineRow,
  ReturnEventView,
  ReturnHeaderRow,
  ReturnLineView,
  SupplierReturnListRow,
} from './supplier-returns.types';

const S = 'app';

type Db = Knex | Knex.Transaction;

@Injectable()
export class SupplierReturnsRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  get knex(): Knex {
    return this.databaseService.getConnection();
  }

  transaction<T>(work: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
    return this.knex.transaction(work);
  }

  /* ------------------------------ headers ------------------------- */

  async findHeader(
    id: string,
    db: Db = this.knex,
    lock = false,
  ): Promise<ReturnHeaderRow | undefined> {
    const query = db<ReturnHeaderRow>('pur_returns')
      .withSchema(S)
      .select('*', db.raw('return_date::text as return_date'))
      .where({ id });

    if (lock) void query.forUpdate();

    return query.first<ReturnHeaderRow | undefined>();
  }

  async insertHeader(
    trx: Knex.Transaction,
    data: Record<string, unknown>,
  ): Promise<void> {
    await trx('pur_returns').withSchema(S).insert(data);
  }

  async updateHeader(
    trx: Knex.Transaction,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await trx('pur_returns')
      .withSchema(S)
      .where({ id })
      .update({ ...data, updated_at: new Date() });
  }

  async findView(id: string): Promise<
    | (ReturnHeaderRow & {
        supplier_name: string | null;
        receipt_number: string | null;
      })
    | undefined
  > {
    const result = await this.knex.raw<{
      rows: (ReturnHeaderRow & {
        supplier_name: string | null;
        receipt_number: string | null;
      })[];
    }>(
      `SELECT r.*, r.return_date::text AS return_date, s.name AS supplier_name, g.grn_number AS receipt_number
         FROM ${S}.pur_returns r
         LEFT JOIN ${S}.pur_suppliers s ON s.id = r.supplier_id
         LEFT JOIN ${S}.pur_goods_receipts g ON g.id = r.receipt_id
        WHERE r.id = ?`,
      [id],
    );

    return result.rows[0];
  }

  /* ------------------------------ lists --------------------------- */

  private listQuery(
    filters: ListSupplierReturnsQueryDto,
    scope: DataScope,
  ): Knex.QueryBuilder {
    const query = this.knex
      .from(`${S}.pur_returns as r`)
      .leftJoin(`${S}.pur_suppliers as s`, 's.id', 'r.supplier_id')
      .leftJoin(`${S}.pur_goods_receipts as g`, 'g.id', 'r.receipt_id');

    applyBranchScope(query, 'r.branch_id', scope);

    if (filters.status) void query.where('r.status', filters.status);
    if (filters.supplier_id)
      void query.where('r.supplier_id', filters.supplier_id);
    if (filters.receipt_id)
      void query.where('r.receipt_id', filters.receipt_id);
    if (filters.branch_id) void query.where('r.branch_id', filters.branch_id);
    if (filters.from) void query.where('r.return_date', '>=', filters.from);
    if (filters.to) void query.where('r.return_date', '<=', filters.to);
    if (filters.search) {
      void query.whereILike('r.return_number', `%${filters.search}%`);
    }

    return query;
  }

  findMany(
    filters: ListSupplierReturnsQueryDto,
    scope: DataScope,
  ): Promise<SupplierReturnListRow[]> {
    const limit = filters.limit ?? 50;
    const page = filters.page ?? 1;

    return this.listQuery(filters, scope)
      .select(
        'r.id',
        'r.return_number',
        'r.status',
        'r.supplier_id',
        's.name as supplier_name',
        'r.receipt_id',
        'g.grn_number as receipt_number',
        'r.branch_id',
        'r.warehouse_id',
        this.knex.raw('r.return_date::text as return_date'),
        'r.reason',
        this.knex.raw('r.subtotal::text as subtotal'),
        this.knex.raw('r.tax_total::text as tax_total'),
        this.knex.raw('r.total::text as total'),
        'r.return_type',
        'r.created_at',
      )
      .orderBy('r.created_at', 'desc')
      .limit(limit)
      .offset((page - 1) * limit);
  }

  async count(
    filters: ListSupplierReturnsQueryDto,
    scope: DataScope,
  ): Promise<number> {
    const row = await this.listQuery(filters, scope)
      .count<{ count: string }[]>({ count: '*' })
      .first();

    return Number(row?.count ?? 0);
  }

  /* ------------------------------ lines --------------------------- */

  async findLines(
    returnId: string,
    db: Db = this.knex,
  ): Promise<ReturnLineView[]> {
    const result = await db.raw<{ rows: ReturnLineView[] }>(
      `SELECT l.id, l.line_no, l.receipt_line_id, l.item_id,
              i.sku AS item_sku, i.name AS item_name, l.uom_id,
              l.qty::text AS qty, l.unit_cost::text AS unit_cost,
              l.tax_group_code, l.tax_rate::text AS tax_rate,
              l.net_amount::text AS net_amount, l.tax_amount::text AS tax_amount,
              l.reason, l.batch_no, l.movement_group_id,
              l.cost_amount::text AS cost_amount, l.posted_tax::text AS posted_tax
         FROM ${S}.pur_return_lines l
         LEFT JOIN ${S}.inv_items i ON i.id = l.item_id
        WHERE l.return_id = ?
        ORDER BY l.line_no`,
      [returnId],
    );

    return result.rows;
  }

  async deleteLines(trx: Knex.Transaction, returnId: string): Promise<void> {
    await trx('pur_return_lines')
      .withSchema(S)
      .where({ return_id: returnId })
      .delete();
  }

  async insertLines(
    trx: Knex.Transaction,
    rows: Record<string, unknown>[],
  ): Promise<void> {
    if (rows.length > 0) {
      await trx('pur_return_lines').withSchema(S).insert(rows);
    }
  }

  async updateLine(
    trx: Knex.Transaction,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await trx('pur_return_lines').withSchema(S).where({ id }).update(data);
  }

  async findEvents(id: string): Promise<ReturnEventView[]> {
    const result = await this.knex.raw<{ rows: ReturnEventView[] }>(
      `SELECT e.id, e.event, e.from_status, e.to_status, e.note,
              e.actor_user_id, u.full_name AS actor_name, e.created_at
         FROM ${S}.pur_document_events e
         LEFT JOIN ${S}.sec_users u ON u.id = e.actor_user_id
        WHERE e.document_type = 'return' AND e.document_id = ?
        ORDER BY e.created_at, e.id`,
      [id],
    );

    return result.rows;
  }

  /* ------------------------------ receipts ------------------------ */

  findReceipt(
    id: string,
    db: Db = this.knex,
  ): Promise<ReceiptHeaderRow | undefined> {
    return db<ReceiptHeaderRow>('pur_goods_receipts')
      .withSchema(S)
      .select(
        'id',
        'grn_number',
        'supplier_id',
        'branch_id',
        'warehouse_id',
        'status',
      )
      .where({ id })
      .first();
  }

  /*
   * Receipt lines (numbers as text), optionally locked for the posting.
   */
  async findReceiptLines(
    receiptId: string,
    ids: string[] | null,
    db: Db = this.knex,
    lock = false,
  ): Promise<ReceiptLineRow[]> {
    const params: Knex.RawBinding[] = [receiptId];
    let filter = '';

    if (ids) {
      filter = ` AND l.id = ANY(?::uuid[])`;
      params.push(`{${ids.join(',')}}`);
    }

    const result = await db.raw<{ rows: ReceiptLineRow[] }>(
      `SELECT l.id, l.receipt_id, l.item_id, l.uom_id,
              l.qty_received::text AS qty_received,
              l.qty_returned::text AS qty_returned,
              l.qty_invoiced::text AS qty_invoiced,
              l.unit_cost::text AS unit_cost, l.tax_group_code,
              l.tax_rate::text AS tax_rate, l.batch_no
         FROM ${S}.pur_goods_receipt_lines l
        WHERE l.receipt_id = ?${filter}
        ORDER BY l.line_no
        ${lock ? 'FOR UPDATE OF l' : ''}`,
      params,
    );

    return result.rows;
  }

  /* debit note, live refunds and the entries of a posted return */
  async postingInfo(
    id: string,
    db: Db = this.knex,
  ): Promise<{
    debit_note_id: string | null;
    refunded: string;
    journal_entries: { id: string; entry_number: string }[];
  }> {
    const note = await db.raw<{ rows: { id: string }[] }>(
      `SELECT id FROM ${S}.pur_debit_notes
        WHERE return_id = ? AND status = 'posted' LIMIT 1`,
      [id],
    );
    const refunded = await db.raw<{ rows: { total: string }[] }>(
      `SELECT COALESCE(SUM(v.amount), 0)::text AS total
         FROM ${S}.acc_cash_vouchers v
         JOIN ${S}.acc_journal_entries je ON je.id = v.journal_entry_id
        WHERE v.source_return_id = ? AND je.status <> 'reversed'`,
      [id],
    );
    const entries = await db.raw<{
      rows: { id: string; entry_number: string }[];
    }>(
      `SELECT DISTINCT je.id, je.entry_number
         FROM ${S}.pur_return_lines l
         JOIN ${S}.acc_journal_entries je
           ON je.source_module = 'INV'
          AND je.source_event_id::text = l.movement_group_id::text
        WHERE l.return_id = ? AND l.movement_group_id IS NOT NULL
        ORDER BY je.entry_number`,
      [id],
    );

    return {
      debit_note_id: note.rows[0]?.id ?? null,
      refunded: refunded.rows[0]?.total ?? '0',
      journal_entries: entries.rows,
    };
  }

  /* the credits a posted return gave to invoices are taken back */
  async releaseInvoiceCredits(
    trx: Knex.Transaction,
    returnId: string,
  ): Promise<void> {
    await trx.raw(
      `UPDATE ${S}.pur_invoices i
          SET credited_amount = GREATEST(i.credited_amount - c.total, 0)
         FROM (SELECT invoice_id, SUM(amount) AS total
                 FROM ${S}.pur_invoice_credits
                WHERE return_id = ? AND invoice_id IS NOT NULL
                GROUP BY invoice_id) c
        WHERE i.id = c.invoice_id`,
      [returnId],
    );
    await trx('pur_invoice_credits')
      .withSchema(S)
      .where({ return_id: returnId })
      .delete();
  }

  async cancelDebitNotesOfReturn(
    trx: Knex.Transaction,
    returnId: string,
    reason: string,
    actorUserId: string,
  ): Promise<void> {
    await trx('pur_debit_notes')
      .withSchema(S)
      .where({ return_id: returnId, status: 'posted' })
      .update({
        status: 'cancelled',
        cancelled_at: new Date(),
        cancelled_by: actorUserId,
        cancel_reason: reason.slice(0, 500),
        updated_at: new Date(),
      });
  }

  async addReturned(
    trx: Knex.Transaction,
    receiptLineId: string,
    qty: string,
  ): Promise<void> {
    await trx.raw(
      `UPDATE ${S}.pur_goods_receipt_lines
          SET qty_returned = qty_returned + ?::numeric
        WHERE id = ?`,
      [qty, receiptLineId],
    );
  }

  async findBatchId(
    trx: Knex.Transaction,
    itemId: string,
    batchNo: string,
  ): Promise<string | null> {
    const row = await trx('inv_batches')
      .withSchema(S)
      .select('id')
      .where({ item_id: itemId, batch_no: batchNo })
      .first<{ id: string } | undefined>();

    return row?.id ?? null;
  }

  async invoiceBelongsToSupplier(
    invoiceId: string,
    supplierId: string,
  ): Promise<boolean> {
    const row = await this.knex<{ id: string; supplier_id: string }>(
      'pur_invoices',
    )
      .withSchema(S)
      .select('id')
      .where({ id: invoiceId, supplier_id: supplierId })
      .first();

    return Boolean(row);
  }

  findSupplier(
    id: string,
    db: Db = this.knex,
  ): Promise<SupplierPayableRow | undefined> {
    return db<SupplierPayableRow>('pur_suppliers')
      .withSchema(S)
      .where('id', id)
      .first();
  }

  /* ------------------------- invoice credits ---------------------- */

  /*
   * The posted invoices that billed this receipt line, newest first
   * (the invoice named on the return first), locked.
   */
  async findInvoicesOfReceiptLine(
    trx: Knex.Transaction,
    receiptLineId: string,
    preferredInvoiceId: string | null,
  ): Promise<
    {
      id: string;
      total: string;
      paid_amount: string;
      credited_amount: string;
    }[]
  > {
    const result = await trx.raw<{
      rows: {
        id: string;
        total: string;
        paid_amount: string;
        credited_amount: string;
      }[];
    }>(
      `SELECT i.id, i.total::text AS total, i.paid_amount::text AS paid_amount,
              i.credited_amount::text AS credited_amount
         FROM ${S}.pur_invoices i
        WHERE i.status = 'posted'
          AND EXISTS (
            SELECT 1 FROM ${S}.pur_invoice_lines il
             WHERE il.invoice_id = i.id AND il.receipt_line_id = ?
          )
        ORDER BY (i.id = ?::uuid) DESC, i.posted_at DESC
        FOR UPDATE OF i`,
      [receiptLineId, preferredInvoiceId],
    );

    return result.rows;
  }

  /* a credit applied to an invoice, or unapplied (invoiceId = null) */
  async addInvoiceCredit(
    trx: Knex.Transaction,
    data: {
      supplier_id: string;
      invoice_id: string | null;
      return_id: string | null;
      debit_note_id?: string | null;
      amount: string;
      created_by: string;
    },
  ): Promise<void> {
    await trx('pur_invoice_credits').withSchema(S).insert(data);

    if (data.invoice_id) {
      await trx.raw(
        `UPDATE ${S}.pur_invoices
            SET credited_amount = credited_amount + ?::numeric
          WHERE id = ?`,
        [data.amount, data.invoice_id],
      );
    }
  }
}

interface SupplierPayableRow {
  id: string;
  name: string;
  payable_account_id: string | null;
}
