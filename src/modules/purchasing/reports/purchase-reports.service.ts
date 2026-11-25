import { Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';

import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';

import type { PurchaseReportQueryDto } from './dto/purchase-reports-query.dto';

const S = 'app';
const DP = 4;

interface Clause {
  sql: string;
  params: unknown[];
}

interface Paged<T> {
  items: T[];
  total: number;
  page: number;
  limit: number;
}

const money = (value: Decimal.Value | null | undefined): string =>
  new Decimal(value ?? 0).toFixed(DP);

/*
 * PUR — purchasing reports. Read-only SQL over the purchasing tables,
 * limited to the branches of the user's data scope. Money: 4-decimal
 * strings. Lists that can be long are paged ({items,total,page,limit}).
 */
@Injectable()
export class PurchaseReportsService {
  constructor(private readonly databaseService: DatabaseService) {}

  private get knex() {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ helpers ------------------------- */

  /* AND <column> in the user's scope (and the optional branch filter) */
  private branch(column: string, scope: DataScope, branchId?: string): Clause {
    let sql = '';
    const params: unknown[] = [];

    if (scope.all_branches) {
      if (scope.excluded_branch_ids.length > 0) {
        sql += ` AND (${column} IS NULL OR ${column} <> ALL(?::uuid[]))`;
        params.push(`{${scope.excluded_branch_ids.join(',')}}`);
      }
    } else if (scope.branch_ids.length === 0) {
      sql += ' AND false';
    } else {
      sql += ` AND ${column} = ANY(?::uuid[])`;
      params.push(`{${scope.branch_ids.join(',')}}`);
    }

    if (branchId) {
      sql += ` AND ${column} = ?`;
      params.push(branchId);
    }

    return { sql, params };
  }

  private range(column: string, from?: string, to?: string): Clause {
    let sql = '';
    const params: unknown[] = [];

    if (from) {
      sql += ` AND ${column} >= ?::date`;
      params.push(from);
    }

    if (to) {
      sql += ` AND ${column} <= ?::date`;
      params.push(to);
    }

    return { sql, params };
  }

  private eq(column: string, value?: string): Clause {
    return value
      ? { sql: ` AND ${column} = ?`, params: [value] }
      : { sql: '', params: [] };
  }

  private join(...clauses: Clause[]): Clause {
    return {
      sql: clauses.map((clause) => clause.sql).join(''),
      params: clauses.flatMap((clause) => clause.params),
    };
  }

  private async rows<T>(sql: string, params: unknown[]): Promise<T[]> {
    const result = await this.knex.raw<{ rows: T[] }>(sql, params as never[]);

    return result.rows;
  }

  private async paged<T>(
    body: string,
    params: unknown[],
    query: PurchaseReportQueryDto,
  ): Promise<Paged<T>> {
    const limit = query.limit ?? 100;
    const page = query.page ?? 1;
    const [count] = await this.rows<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM (${body}) t`,
      params,
    );
    const items = await this.rows<T>(`${body} LIMIT ? OFFSET ?`, [
      ...params,
      limit,
      (page - 1) * limit,
    ]);

    return { items, total: Number(count?.count ?? 0), page, limit };
  }

  /* ------------------------------ open orders --------------------- */

  /*
   * Orders still waiting for goods (remaining qty) or for an invoice
   * (received, not yet invoiced), with the days they are late.
   */
  async openOrders(query: PurchaseReportQueryDto, scope: DataScope) {
    const where = this.join(
      this.branch('o.branch_id', scope, query.branch_id),
      this.eq('o.supplier_id', query.supplier_id),
      this.range('o.order_date', query.from, query.to),
    );
    const asOf = query.as_of ?? null;

    const body = `
      SELECT o.id AS order_id, o.po_number, o.status, o.supplier_id,
             s.name AS supplier_name, o.branch_id,
             o.order_date::text AS order_date,
             o.expected_date::text AS expected_date,
             ROUND(SUM(l.qty_ordered * l.unit_price), 4)::text AS ordered_value,
             ROUND(SUM(GREATEST(l.qty_ordered - l.qty_received, 0)), 4)::text AS remaining_qty,
             ROUND(SUM(GREATEST(l.qty_ordered - l.qty_received, 0) * l.unit_price), 4)::text AS remaining_value,
             ROUND(SUM(GREATEST(l.qty_received - l.qty_invoiced, 0) * l.unit_price), 4)::text AS received_not_invoiced_value,
             CASE WHEN o.expected_date IS NOT NULL
                       AND o.expected_date < COALESCE(?::date, CURRENT_DATE)
                       AND SUM(GREATEST(l.qty_ordered - l.qty_received, 0)) > 0
                  THEN COALESCE(?::date, CURRENT_DATE) - o.expected_date
                  ELSE 0 END AS days_late
        FROM ${S}.pur_purchase_orders o
        JOIN ${S}.pur_purchase_order_lines l ON l.order_id = o.id
        JOIN ${S}.pur_suppliers s ON s.id = o.supplier_id
       WHERE o.status IN ('approved', 'sent', 'partially_received', 'received')
             ${where.sql}
       GROUP BY o.id, s.name
      HAVING SUM(GREATEST(l.qty_ordered - l.qty_received, 0)) > 0
          OR SUM(GREATEST(l.qty_received - l.qty_invoiced, 0)) > 0
       ORDER BY days_late DESC, o.expected_date NULLS LAST, o.po_number`;

    const result = await this.paged<{
      remaining_value: string;
      received_not_invoiced_value: string;
      days_late: number;
    }>(body, [asOf, asOf, ...where.params], query);

    return {
      as_of: query.as_of ?? null,
      ...result,
      totals: {
        remaining_value: money(
          result.items.reduce(
            (sum, row) => sum.plus(row.remaining_value),
            new Decimal(0),
          ),
        ),
        received_not_invoiced_value: money(
          result.items.reduce(
            (sum, row) => sum.plus(row.received_not_invoiced_value),
            new Decimal(0),
          ),
        ),
        note: 'Totals cover the returned page only.',
      },
    };
  }

  /* ------------------------------ AP aging ------------------------ */

  /*
   * Unpaid posted invoices by days past the due date:
   * current (not yet due), 1-30, 31-60, 61-90, 90+. With supplier_id the
   * open invoices of that supplier are listed too.
   */
  async apAging(query: PurchaseReportQueryDto, scope: DataScope) {
    const where = this.join(
      this.branch('i.branch_id', scope, query.branch_id),
      this.eq('i.supplier_id', query.supplier_id),
    );
    const asOf = query.as_of ?? null;

    const open = `
      SELECT i.id, i.invoice_number, i.supplier_invoice_no, i.supplier_id,
             i.branch_id, i.invoice_date::text AS invoice_date,
             i.due_date::text AS due_date, i.total, i.paid_amount,
             i.credited_amount,
             (i.total - i.paid_amount - i.credited_amount) AS balance,
             (COALESCE(?::date, CURRENT_DATE) - i.due_date) AS days_past_due
        FROM ${S}.pur_invoices i
       WHERE i.status = 'posted'
         AND i.invoice_date <= COALESCE(?::date, CURRENT_DATE)
         AND i.total - i.paid_amount - i.credited_amount > 0.00005
             ${where.sql}`;

    const bucket = (condition: string): string =>
      `ROUND(COALESCE(SUM(o.balance) FILTER (WHERE ${condition}), 0), 4)::text`;

    const suppliers = await this.rows<{
      supplier_id: string;
      supplier_name: string;
      current: string;
      d1_30: string;
      d31_60: string;
      d61_90: string;
      d91_plus: string;
      total: string;
    }>(
      `SELECT o.supplier_id, s.name AS supplier_name,
              ${bucket('o.days_past_due <= 0')} AS current,
              ${bucket('o.days_past_due BETWEEN 1 AND 30')} AS d1_30,
              ${bucket('o.days_past_due BETWEEN 31 AND 60')} AS d31_60,
              ${bucket('o.days_past_due BETWEEN 61 AND 90')} AS d61_90,
              ${bucket('o.days_past_due > 90')} AS d91_plus,
              ROUND(SUM(o.balance), 4)::text AS total
         FROM (${open}) o
         JOIN ${S}.pur_suppliers s ON s.id = o.supplier_id
        GROUP BY o.supplier_id, s.name
        ORDER BY SUM(o.balance) DESC`,
      [asOf, asOf, ...where.params],
    );

    const sum = (
      key: 'current' | 'd1_30' | 'd31_60' | 'd61_90' | 'd91_plus' | 'total',
    ) =>
      money(
        suppliers.reduce((total, row) => total.plus(row[key]), new Decimal(0)),
      );

    const invoices = query.supplier_id
      ? await this.rows(
          `SELECT o.id, o.invoice_number, o.supplier_invoice_no, o.invoice_date,
                  o.due_date, ROUND(o.total, 4)::text AS total,
                  ROUND(o.paid_amount, 4)::text AS paid_amount,
                  ROUND(o.balance, 4)::text AS balance, o.days_past_due
             FROM (${open}) o ORDER BY o.due_date, o.invoice_number`,
          [asOf, asOf, ...where.params],
        )
      : undefined;

    return {
      as_of: query.as_of ?? null,
      suppliers,
      totals: {
        current: sum('current'),
        d1_30: sum('d1_30'),
        d31_60: sum('d31_60'),
        d61_90: sum('d61_90'),
        d91_plus: sum('d91_plus'),
        total: sum('total'),
      },
      invoices,
      note: 'Balances use the paid amount as of today (payments made after as_of are not rolled back).',
    };
  }

  /* ------------------------------ purchases by supplier ----------- */

  async purchasesBySupplier(query: PurchaseReportQueryDto, scope: DataScope) {
    const supplier = this.eq('x.supplier_id', query.supplier_id);

    const invoiceWhere = this.join(
      this.branch('x.branch_id', scope, query.branch_id),
      this.range('x.invoice_date', query.from, query.to),
      supplier,
    );
    const receiptWhere = this.join(
      this.branch('r.branch_id', scope, query.branch_id),
      this.range('r.receipt_date', query.from, query.to),
      this.eq('r.supplier_id', query.supplier_id),
    );
    const returnWhere = this.join(
      this.branch('x.branch_id', scope, query.branch_id),
      this.range('x.return_date', query.from, query.to),
      supplier,
    );

    const [invoices, receipts, returns] = await Promise.all([
      this.rows<{
        supplier_id: string;
        invoices: string;
        net: string;
        tax: string;
        total: string;
      }>(
        `SELECT x.supplier_id, COUNT(*)::text AS invoices,
                ROUND(SUM(x.subtotal), 4)::text AS net,
                ROUND(SUM(x.tax_total), 4)::text AS tax,
                ROUND(SUM(x.total), 4)::text AS total
           FROM ${S}.pur_invoices x
          WHERE x.status = 'posted' ${invoiceWhere.sql}
          GROUP BY x.supplier_id`,
        invoiceWhere.params,
      ),
      this.rows<{ supplier_id: string; value: string }>(
        `SELECT r.supplier_id,
                ROUND(SUM(l.qty_received * l.unit_cost), 4)::text AS value
           FROM ${S}.pur_goods_receipts r
           JOIN ${S}.pur_goods_receipt_lines l ON l.receipt_id = r.id
          WHERE r.status = 'posted' ${receiptWhere.sql}
          GROUP BY r.supplier_id`,
        receiptWhere.params,
      ),
      this.rows<{ supplier_id: string; value: string }>(
        `SELECT x.supplier_id, ROUND(SUM(x.subtotal), 4)::text AS value
           FROM ${S}.pur_returns x
          WHERE x.status = 'posted' ${returnWhere.sql}
          GROUP BY x.supplier_id`,
        returnWhere.params,
      ),
    ]);

    const ids = [
      ...new Set([
        ...invoices.map((row) => row.supplier_id),
        ...receipts.map((row) => row.supplier_id),
        ...returns.map((row) => row.supplier_id),
      ]),
    ];
    const names = new Map(
      ids.length === 0
        ? []
        : (
            await this.rows<{ id: string; name: string }>(
              `SELECT id, name FROM ${S}.pur_suppliers WHERE id = ANY(?::uuid[])`,
              [`{${ids.join(',')}}`],
            )
          ).map((row) => [row.id, row.name]),
    );

    const items = ids
      .map((id) => {
        const invoice = invoices.find((row) => row.supplier_id === id);
        const receipt = receipts.find((row) => row.supplier_id === id);
        const returned = returns.find((row) => row.supplier_id === id);

        return {
          supplier_id: id,
          supplier_name: names.get(id) ?? null,
          invoice_count: Number(invoice?.invoices ?? 0),
          invoiced_net: money(invoice?.net),
          invoiced_tax: money(invoice?.tax),
          invoiced_total: money(invoice?.total),
          received_value: money(receipt?.value),
          returned_value: money(returned?.value),
          net_received_value: money(
            new Decimal(receipt?.value ?? 0).minus(returned?.value ?? 0),
          ),
        };
      })
      .sort((a, b) =>
        new Decimal(b.invoiced_total).comparedTo(a.invoiced_total),
      );

    const total = (key: keyof (typeof items)[number]): string =>
      money(
        items.reduce(
          (sum, row) => sum.plus(row[key] as string),
          new Decimal(0),
        ),
      );

    return {
      from: query.from ?? null,
      to: query.to ?? null,
      items,
      totals: {
        invoiced_net: total('invoiced_net'),
        invoiced_tax: total('invoiced_tax'),
        invoiced_total: total('invoiced_total'),
        received_value: total('received_value'),
        returned_value: total('returned_value'),
        net_received_value: total('net_received_value'),
      },
    };
  }

  /* ------------------------------ purchases by item --------------- */

  /*
   * Posted receipts by item and unit: quantity, value, average and last
   * price (quantities are per unit of measure as received).
   */
  async purchasesByItem(query: PurchaseReportQueryDto, scope: DataScope) {
    const where = this.join(
      this.branch('r.branch_id', scope, query.branch_id),
      this.range('r.receipt_date', query.from, query.to),
      this.eq('r.supplier_id', query.supplier_id),
      this.eq('l.item_id', query.item_id),
    );

    const body = `
      SELECT l.item_id, i.sku AS item_sku, i.name AS item_name, l.uom_id,
             ROUND(SUM(l.qty_received), 4)::text AS qty_received,
             ROUND(SUM(l.qty_returned), 4)::text AS qty_returned,
             ROUND(SUM(l.qty_received * l.unit_cost), 4)::text AS value,
             ROUND(SUM(l.qty_received * l.unit_cost) / NULLIF(SUM(l.qty_received), 0), 4)::text AS average_price,
             ROUND((ARRAY_AGG(l.unit_cost ORDER BY r.receipt_date DESC, r.created_at DESC))[1], 4)::text AS last_price,
             MAX(r.receipt_date)::text AS last_receipt_date
        FROM ${S}.pur_goods_receipts r
        JOIN ${S}.pur_goods_receipt_lines l ON l.receipt_id = r.id
        JOIN ${S}.inv_items i ON i.id = l.item_id
       WHERE r.status = 'posted' AND l.qty_received > 0 ${where.sql}
       GROUP BY l.item_id, i.sku, i.name, l.uom_id
       ORDER BY SUM(l.qty_received * l.unit_cost) DESC, i.name`;

    return {
      from: query.from ?? null,
      to: query.to ?? null,
      ...(await this.paged(body, where.params, query)),
    };
  }

  /* ------------------------------ price variance ------------------ */

  /*
   * Posted invoice lines whose price differs from the received cost
   * (price_variance <> 0), by item and supplier. Positive = we paid more
   * than the goods were received at.
   */
  async priceVariance(query: PurchaseReportQueryDto, scope: DataScope) {
    const where = this.join(
      this.branch('i.branch_id', scope, query.branch_id),
      this.range('i.invoice_date', query.from, query.to),
      this.eq('i.supplier_id', query.supplier_id),
      this.eq('l.item_id', query.item_id),
    );

    const base = `
        FROM ${S}.pur_invoice_lines l
        JOIN ${S}.pur_invoices i ON i.id = l.invoice_id
        JOIN ${S}.inv_items it ON it.id = l.item_id
        JOIN ${S}.pur_suppliers s ON s.id = i.supplier_id
       WHERE i.status = 'posted' AND l.price_variance <> 0 ${where.sql}`;

    const body = `
      SELECT l.item_id, it.sku AS item_sku, it.name AS item_name,
             i.supplier_id, s.name AS supplier_name,
             COUNT(*)::text AS invoice_lines,
             ROUND(SUM(l.qty), 4)::text AS qty,
             ROUND(AVG(l.received_unit_cost), 4)::text AS average_received_cost,
             ROUND(AVG(l.unit_price), 4)::text AS average_invoice_price,
             ROUND(SUM(l.price_variance), 4)::text AS variance
      ${base}
       GROUP BY l.item_id, it.sku, it.name, i.supplier_id, s.name
       ORDER BY ABS(SUM(l.price_variance)) DESC`;

    const [totals] = await this.rows<{ variance: string; lines: string }>(
      `SELECT ROUND(COALESCE(SUM(l.price_variance), 0), 4)::text AS variance,
              COUNT(*)::text AS lines ${base}`,
      where.params,
    );

    return {
      from: query.from ?? null,
      to: query.to ?? null,
      ...(await this.paged(body, where.params, query)),
      totals: {
        variance: money(totals?.variance),
        invoice_lines: Number(totals?.lines ?? 0),
      },
    };
  }

  /* ------------------------------ received, not invoiced ---------- */

  async receiptsNotInvoiced(query: PurchaseReportQueryDto, scope: DataScope) {
    const where = this.join(
      this.branch('r.branch_id', scope, query.branch_id),
      this.eq('r.supplier_id', query.supplier_id),
      this.eq('l.item_id', query.item_id),
    );
    const asOf = query.as_of ?? null;

    const open = `
        FROM ${S}.pur_goods_receipts r
        JOIN ${S}.pur_goods_receipt_lines l ON l.receipt_id = r.id
        JOIN ${S}.pur_suppliers s ON s.id = r.supplier_id
        JOIN ${S}.inv_items i ON i.id = l.item_id
       WHERE r.status = 'posted'
         AND r.receipt_date <= COALESCE(?::date, CURRENT_DATE)
         AND l.qty_received - l.qty_returned - l.qty_invoiced > 0
             ${where.sql}`;

    const body = `
      SELECT l.id AS receipt_line_id, r.id AS receipt_id, r.grn_number,
             r.supplier_id, s.name AS supplier_name,
             r.receipt_date::text AS receipt_date,
             (COALESCE(?::date, CURRENT_DATE) - r.receipt_date) AS age_days,
             l.item_id, i.sku AS item_sku, i.name AS item_name, l.uom_id,
             ROUND(l.qty_received - l.qty_returned - l.qty_invoiced, 4)::text AS qty_open,
             ROUND(l.unit_cost, 4)::text AS unit_cost,
             ROUND((l.qty_received - l.qty_returned - l.qty_invoiced) * l.unit_cost, 4)::text AS value
      ${open}
       ORDER BY age_days DESC, r.grn_number, l.line_no`;

    const bySupplier = await this.rows<{
      supplier_id: string;
      supplier_name: string;
      value: string;
      oldest_age_days: number;
    }>(
      `SELECT r.supplier_id, s.name AS supplier_name,
              ROUND(SUM((l.qty_received - l.qty_returned - l.qty_invoiced) * l.unit_cost), 4)::text AS value,
              MAX(COALESCE(?::date, CURRENT_DATE) - r.receipt_date) AS oldest_age_days
      ${open}
       GROUP BY r.supplier_id, s.name
       ORDER BY SUM((l.qty_received - l.qty_returned - l.qty_invoiced) * l.unit_cost) DESC`,
      [asOf, asOf, ...where.params],
    );

    return {
      as_of: query.as_of ?? null,
      ...(await this.paged(body, [asOf, asOf, ...where.params], query)),
      by_supplier: bySupplier,
      totals: {
        value: money(
          bySupplier.reduce((sum, row) => sum.plus(row.value), new Decimal(0)),
        ),
      },
    };
  }

  /* ------------------------------ supplier performance ------------ */

  /*
   * Per supplier, orders placed in the period:
   * - on_time_pct: receipts of orders with an expected date that arrived
   *   on or before it;
   * - fill_rate_pct: average per order line of received ÷ ordered (max 100);
   * - rejected_pct: average per receipt line of rejected ÷ (received +
   *   rejected), receipts of the period.
   */
  async supplierPerformance(query: PurchaseReportQueryDto, scope: DataScope) {
    const orderWhere = this.join(
      this.branch('o.branch_id', scope, query.branch_id),
      this.range('o.order_date', query.from, query.to),
      this.eq('o.supplier_id', query.supplier_id),
    );
    const receiptWhere = this.join(
      this.branch('r.branch_id', scope, query.branch_id),
      this.range('r.receipt_date', query.from, query.to),
      this.eq('r.supplier_id', query.supplier_id),
    );

    const [orders, timing, quality] = await Promise.all([
      this.rows<{
        supplier_id: string;
        orders: string;
        ordered_value: string;
        fill_rate_pct: string | null;
      }>(
        `SELECT o.supplier_id, COUNT(DISTINCT o.id)::text AS orders,
                ROUND(SUM(l.qty_ordered * l.unit_price), 4)::text AS ordered_value,
                ROUND(AVG(LEAST(l.qty_received / l.qty_ordered, 1)) * 100, 2)::text AS fill_rate_pct
           FROM ${S}.pur_purchase_orders o
           JOIN ${S}.pur_purchase_order_lines l ON l.order_id = o.id
          WHERE o.status NOT IN ('draft', 'pending_approval', 'cancelled')
                ${orderWhere.sql}
          GROUP BY o.supplier_id`,
        orderWhere.params,
      ),
      this.rows<{
        supplier_id: string;
        receipts: string;
        on_time: string;
      }>(
        `SELECT r.supplier_id, COUNT(*)::text AS receipts,
                COUNT(*) FILTER (WHERE r.receipt_date <= o.expected_date)::text AS on_time
           FROM ${S}.pur_goods_receipts r
           JOIN ${S}.pur_purchase_orders o ON o.id = r.order_id
          WHERE r.status = 'posted' AND o.expected_date IS NOT NULL
                ${receiptWhere.sql}
          GROUP BY r.supplier_id`,
        receiptWhere.params,
      ),
      this.rows<{ supplier_id: string; rejected_pct: string | null }>(
        `SELECT r.supplier_id,
                ROUND(AVG(l.qty_rejected / NULLIF(l.qty_received + l.qty_rejected, 0)) * 100, 2)::text AS rejected_pct
           FROM ${S}.pur_goods_receipts r
           JOIN ${S}.pur_goods_receipt_lines l ON l.receipt_id = r.id
          WHERE r.status = 'posted' ${receiptWhere.sql}
          GROUP BY r.supplier_id`,
        receiptWhere.params,
      ),
    ]);

    const ids = [
      ...new Set([
        ...orders.map((row) => row.supplier_id),
        ...timing.map((row) => row.supplier_id),
        ...quality.map((row) => row.supplier_id),
      ]),
    ];
    const names = new Map(
      ids.length === 0
        ? []
        : (
            await this.rows<{ id: string; name: string }>(
              `SELECT id, name FROM ${S}.pur_suppliers WHERE id = ANY(?::uuid[])`,
              [`{${ids.join(',')}}`],
            )
          ).map((row) => [row.id, row.name]),
    );

    const items = ids
      .map((id) => {
        const order = orders.find((row) => row.supplier_id === id);
        const time = timing.find((row) => row.supplier_id === id);
        const rejected = quality.find((row) => row.supplier_id === id);
        const receipts = Number(time?.receipts ?? 0);

        return {
          supplier_id: id,
          supplier_name: names.get(id) ?? null,
          orders: Number(order?.orders ?? 0),
          ordered_value: money(order?.ordered_value),
          receipts_with_expected_date: receipts,
          on_time_pct:
            receipts > 0
              ? new Decimal(time?.on_time ?? 0)
                  .times(100)
                  .dividedBy(receipts)
                  .toFixed(2)
              : null,
          fill_rate_pct: order?.fill_rate_pct ?? null,
          rejected_pct: rejected?.rejected_pct ?? null,
        };
      })
      .sort((a, b) => b.orders - a.orders);

    return { from: query.from ?? null, to: query.to ?? null, items };
  }

  /* ------------------------ supplier reconciliation ----------------- */

  /*
   * The supplier's account in the general ledger against the purchasing
   * sub-ledger:
   *
   *   expected = open invoices + received-not-invoiced goods
   *              − unallocated payments − unapplied credits
   *
   * The ledger credits the supplier when goods are RECEIVED (net of
   * tax) and again when the invoice is posted (tax and price variance),
   * so goods received but not yet invoiced are already in the ledger
   * balance. `difference` = ledger − expected: manual entries on the
   * supplier account, opening balances, or returns posted before the
   * invoice credits existed.
   */
  async supplierReconciliation(
    query: PurchaseReportQueryDto,
    scope: DataScope,
  ) {
    const glWhere = this.branch('sa.book_branch_id', scope, query.branch_id);
    const invWhere = this.branch('i.branch_id', scope, query.branch_id);
    const rniWhere = this.branch('r.branch_id', scope, query.branch_id);
    const unpWhere = this.branch('v.book_branch_id', scope, query.branch_id);
    const supplier = this.eq('s.id', query.supplier_id);

    const rows = await this.rows<{
      supplier_id: string;
      supplier_code: string;
      supplier_name: string;
      gl_balance: string;
      open_invoices: string;
      received_not_invoiced: string;
      unallocated_payments: string;
      unapplied_credits: string;
    }>(
      `WITH gl AS (
         SELECT sa.supplier_id, SUM(l.credit - l.debit) AS v
           FROM ${S}.acc_supplier_accounts sa
           JOIN ${S}.acc_journal_lines l ON l.account_id = sa.account_id
           JOIN ${S}.acc_journal_entries e
             ON e.id = l.entry_id AND e.status IN ('posted', 'reversed')
          WHERE true ${glWhere.sql}
          GROUP BY sa.supplier_id
       ), inv AS (
         SELECT i.supplier_id,
                SUM(i.total - i.paid_amount - i.credited_amount) AS v
           FROM ${S}.pur_invoices i
          WHERE i.status = 'posted' ${invWhere.sql}
          GROUP BY i.supplier_id
       ), rni AS (
         SELECT r.supplier_id,
                SUM(GREATEST(l.qty_received - l.qty_returned - l.qty_invoiced, 0)
                    * l.unit_cost) AS v
           FROM ${S}.pur_goods_receipt_lines l
           JOIN ${S}.pur_goods_receipts r ON r.id = l.receipt_id
          WHERE r.status = 'posted' ${rniWhere.sql}
          GROUP BY r.supplier_id
       ), unp AS (
         SELECT v.party_id AS supplier_id,
                SUM(v.amount - COALESCE(a.allocated, 0)) AS v
           FROM ${S}.acc_cash_vouchers v
           JOIN ${S}.acc_journal_entries je
             ON je.id = v.journal_entry_id AND je.status = 'posted'
           LEFT JOIN (
             SELECT cash_voucher_id, SUM(amount) AS allocated
               FROM ${S}.pur_invoice_payments
              WHERE voided_at IS NULL
              GROUP BY cash_voucher_id
           ) a ON a.cash_voucher_id = v.id
          WHERE v.kind = 'payment' AND v.party_type = 'supplier' ${unpWhere.sql}
          GROUP BY v.party_id
       ), crd AS (
         SELECT c.supplier_id, SUM(c.amount) AS v
           FROM ${S}.pur_invoice_credits c
          WHERE c.invoice_id IS NULL
          GROUP BY c.supplier_id
       )
       SELECT s.id AS supplier_id, s.code AS supplier_code, s.name AS supplier_name,
              COALESCE(gl.v, 0)::text AS gl_balance,
              COALESCE(inv.v, 0)::text AS open_invoices,
              COALESCE(rni.v, 0)::text AS received_not_invoiced,
              COALESCE(unp.v, 0)::text AS unallocated_payments,
              COALESCE(crd.v, 0)::text AS unapplied_credits
         FROM ${S}.pur_suppliers s
         LEFT JOIN gl ON gl.supplier_id = s.id
         LEFT JOIN inv ON inv.supplier_id = s.id
         LEFT JOIN rni ON rni.supplier_id = s.id
         LEFT JOIN unp ON unp.supplier_id = s.id
         LEFT JOIN crd ON crd.supplier_id = s.id
        WHERE (gl.v IS NOT NULL OR inv.v IS NOT NULL OR rni.v IS NOT NULL
               OR unp.v IS NOT NULL OR crd.v IS NOT NULL) ${supplier.sql}
        ORDER BY s.name`,
      [
        ...glWhere.params,
        ...invWhere.params,
        ...rniWhere.params,
        ...unpWhere.params,
        ...supplier.params,
      ],
    );

    const items = rows.map((row) => {
      const expected = new Decimal(row.open_invoices)
        .plus(row.received_not_invoiced)
        .minus(row.unallocated_payments)
        .minus(row.unapplied_credits);
      const difference = new Decimal(row.gl_balance).minus(expected);

      return {
        supplier_id: row.supplier_id,
        supplier_code: row.supplier_code,
        supplier_name: row.supplier_name,
        gl_balance: money(row.gl_balance),
        open_invoices: money(row.open_invoices),
        received_not_invoiced: money(row.received_not_invoiced),
        unallocated_payments: money(row.unallocated_payments),
        unapplied_credits: money(row.unapplied_credits),
        expected_balance: money(expected),
        difference: money(difference),
        matched: difference.abs().lt(0.00005),
      };
    });

    return {
      items,
      totals: {
        gl_balance: money(
          items.reduce((sum, row) => sum.plus(row.gl_balance), new Decimal(0)),
        ),
        expected_balance: money(
          items.reduce(
            (sum, row) => sum.plus(row.expected_balance),
            new Decimal(0),
          ),
        ),
        difference: money(
          items.reduce((sum, row) => sum.plus(row.difference), new Decimal(0)),
        ),
      },
    };
  }

  /* ------------------------- input tax ledger ----------------------- */

  /*
   * Every input-tax line behind the VAT return, traceable to its
   * document: posted purchase invoices (+) and posted supplier returns
   * (−) and posted manual debit notes (−; the ones created by a return are
   * the return itself), with the tax group, its treatment (standard / zero-rated /
   * exempt), the rate and the amounts. The summary is grouped by
   * treatment, group and rate so the return can be prepared by
   * classification and period.
   *
   * This is the INTERNAL ledger. It does not decide whether a line is
   * deductible (that needs the accountant's rule per tax group) and it
   * is not an official filing.
   */
  async inputTaxLedger(query: PurchaseReportQueryDto, scope: DataScope) {
    const invWhere = this.join(
      this.branch('i.branch_id', scope, query.branch_id),
      this.eq('i.supplier_id', query.supplier_id),
      this.range('i.invoice_date', query.from, query.to),
    );
    const retWhere = this.join(
      this.branch('r.branch_id', scope, query.branch_id),
      this.eq('r.supplier_id', query.supplier_id),
      this.range('r.return_date', query.from, query.to),
    );
    const dnWhere = this.join(
      this.branch('d.branch_id', scope, query.branch_id),
      this.eq('d.supplier_id', query.supplier_id),
      this.range('d.note_date', query.from, query.to),
    );

    const body = `
      SELECT 'invoice' AS document_type, i.id AS document_id,
             i.invoice_number AS document_number, i.invoice_date::text AS document_date,
             i.posted_at::text AS posted_at, i.journal_entry_id,
             i.supplier_id, s.name AS supplier_name, i.branch_id,
             l.tax_group_code, COALESCE(g.tax_treatment, 'unknown') AS tax_treatment,
             l.tax_rate::text AS tax_rate,
             l.net_amount::text AS net_amount, l.tax_amount::text AS tax_amount
        FROM ${S}.pur_invoice_lines l
        JOIN ${S}.pur_invoices i ON i.id = l.invoice_id AND i.status = 'posted'
        JOIN ${S}.pur_suppliers s ON s.id = i.supplier_id
        LEFT JOIN ${S}.tax_groups g ON g.code = l.tax_group_code
       WHERE true ${invWhere.sql}
      UNION ALL
      SELECT 'supplier_return', r.id, r.return_number, r.return_date::text,
             r.posted_at::text, r.tax_journal_entry_id,
             r.supplier_id, s.name, r.branch_id,
             l.tax_group_code, COALESCE(g.tax_treatment, 'unknown'),
             l.tax_rate::text,
             (-l.net_amount)::text, (-l.tax_amount)::text
        FROM ${S}.pur_return_lines l
        JOIN ${S}.pur_returns r ON r.id = l.return_id AND r.status = 'posted'
        JOIN ${S}.pur_suppliers s ON s.id = r.supplier_id
        LEFT JOIN ${S}.tax_groups g ON g.code = l.tax_group_code
       WHERE true ${retWhere.sql}
      UNION ALL
      SELECT 'debit_note', d.id, d.debit_note_number, d.note_date::text,
             d.posted_at::text, d.journal_entry_id,
             d.supplier_id, s.name, d.branch_id,
             d.tax_group_code, COALESCE(g.tax_treatment, 'unknown'),
             d.tax_rate::text,
             (-d.subtotal)::text, (-d.tax_total)::text
        FROM ${S}.pur_debit_notes d
        JOIN ${S}.pur_suppliers s ON s.id = d.supplier_id
        LEFT JOIN ${S}.tax_groups g ON g.code = d.tax_group_code
       WHERE d.kind = 'manual' AND d.status = 'posted' ${dnWhere.sql}
      ORDER BY document_date, document_number`;
    const params = [...invWhere.params, ...retWhere.params, ...dnWhere.params];

    const summary = await this.rows<{
      tax_treatment: string;
      tax_group_code: string | null;
      tax_rate: string;
      net_amount: string;
      tax_amount: string;
    }>(
      `SELECT tax_treatment, tax_group_code, tax_rate,
              SUM(net_amount::numeric)::text AS net_amount,
              SUM(tax_amount::numeric)::text AS tax_amount
         FROM (${body}) t
        GROUP BY tax_treatment, tax_group_code, tax_rate
        ORDER BY tax_treatment, tax_group_code, tax_rate`,
      params,
    );
    const lines = await this.paged<Record<string, unknown>>(
      body,
      params,
      query,
    );

    return {
      summary: summary.map((row) => ({
        ...row,
        net_amount: money(row.net_amount),
        tax_amount: money(row.tax_amount),
      })),
      totals: {
        net_amount: money(
          summary.reduce(
            (sum, row) => sum.plus(row.net_amount),
            new Decimal(0),
          ),
        ),
        tax_amount: money(
          summary.reduce(
            (sum, row) => sum.plus(row.tax_amount),
            new Decimal(0),
          ),
        ),
      },
      ...lines,
    };
  }
}
