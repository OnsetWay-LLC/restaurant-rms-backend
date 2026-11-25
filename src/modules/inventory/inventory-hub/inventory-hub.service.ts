import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';

import type { InventoryHubQueryDto } from './inventory-hub.dto';

/*
 * T1_REPORTS_IO: the nine inventory report-hub reports of the owner's
 * screens (stock balances, movement summary, item card, expiry, batches,
 * dead stock, shortages, manual adjustments, count variances). Read-only,
 * computed from the append-only ledger inv_stock_movements (balance =
 * SUM(qty_signed)), limited to the caller's branches. Every report answers
 * the same envelope so the generic output bridge prints / exports it as
 * PDF, Word, Excel, CSV or HTML: { slug, title, title_ar, filters, columns,
 * rows, totals }.
 */

export type InventoryHubSlug =
  | 'stock-balances'
  | 'movement-summary'
  | 'item-card'
  | 'expiry'
  | 'batches'
  | 'dead-stock'
  | 'shortages'
  | 'manual-adjustments'
  | 'count-variances';

export const INVENTORY_HUB_SLUGS: readonly InventoryHubSlug[] = [
  'stock-balances',
  'movement-summary',
  'item-card',
  'expiry',
  'batches',
  'dead-stock',
  'shortages',
  'manual-adjustments',
  'count-variances',
];

export interface InventoryHubColumn {
  key: string;
  label: string;
  label_en: string;
  type: 'text' | 'integer' | 'number' | 'money' | 'date' | 'datetime';
}

export type InventoryHubRow = Record<string, string | number | boolean | null>;

export interface InventoryHubReport {
  slug: InventoryHubSlug;
  title: string;
  title_ar: string;
  filters: { label: string; label_en: string; value: string }[];
  columns: InventoryHubColumn[];
  rows: InventoryHubRow[];
  totals: Record<string, string> | null;
  row_count: number;
  generated_at: string;
}

interface Clause {
  sql: string;
  params: unknown[];
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/* a validated date is inlined (it can never carry SQL) */
function lit(value: string, name: string): string {
  if (!DATE_RE.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) {
    throw new BadRequestException({
      code: 'INVALID_FILTER',
      filter: name,
      message: `${name} must be a valid YYYY-MM-DD date.`,
    });
  }

  return `DATE '${value}'`;
}

function col(
  key: string,
  label: string,
  label_en: string,
  type: InventoryHubColumn['type'] = 'text',
): InventoryHubColumn {
  return { key, label, label_en, type };
}

const LIMIT_ROWS = 20000;

@Injectable()
export class InventoryHubService {
  constructor(private readonly databaseService: DatabaseService) {}

  private async rows<T>(sql: string, params: unknown[]): Promise<T[]> {
    const result = await this.databaseService
      .getConnection()
      .raw<{ rows: T[] }>(
        `${sql} LIMIT ${String(LIMIT_ROWS)}`,
        params as Knex.RawBinding[],
      );

    return result.rows;
  }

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

  private where(
    query: InventoryHubQueryDto,
    scope: DataScope,
    alias: { move: string; item: string },
  ): Clause {
    const b = this.branch(`${alias.move}.branch_id`, scope, query.branch_id);
    let sql = b.sql;
    const params = [...b.params];

    if (query.warehouse_id) {
      sql += ` AND ${alias.move}.warehouse_id = ?`;
      params.push(query.warehouse_id);
    }

    if (query.item_id) {
      sql += ` AND ${alias.move}.item_id = ?`;
      params.push(query.item_id);
    }

    if (query.search && query.search.trim() !== '') {
      sql += ` AND (${alias.item}.name ILIKE ? OR ${alias.item}.sku ILIKE ?)`;
      params.push(`%${query.search.trim()}%`, `%${query.search.trim()}%`);
    }

    return { sql, params };
  }

  private total(rows: InventoryHubRow[], key: string): string {
    return rows
      .reduce(
        (sum, r) => sum.plus(new Decimal(String(r[key] ?? '0'))),
        new Decimal(0),
      )
      .toFixed(4);
  }

  private finish(
    slug: InventoryHubSlug,
    title_ar: string,
    title: string,
    query: InventoryHubQueryDto,
    columns: InventoryHubColumn[],
    rows: InventoryHubRow[],
    totals: Record<string, string> | null,
  ): InventoryHubReport {
    const filters: InventoryHubReport['filters'] = [];
    const add = (
      label: string,
      label_en: string,
      value: string | number | boolean | undefined,
    ): void => {
      if (value !== undefined && value !== '')
        filters.push({ label, label_en, value: String(value) });
    };

    add('من تاريخ', 'From', query.from);
    add('إلى تاريخ', 'To', query.to);
    add('بتاريخ', 'As of', query.as_of);
    add('عدد الأيام', 'Days', query.days);
    add('بحث', 'Search', query.search);

    return {
      slug,
      title,
      title_ar,
      filters,
      columns,
      rows,
      totals,
      row_count: rows.length,
      generated_at: new Date().toISOString(),
    };
  }

  async run(
    slug: string,
    query: InventoryHubQueryDto,
    scope: DataScope,
  ): Promise<InventoryHubReport> {
    switch (slug) {
      case 'stock-balances':
        return this.stockBalances(query, scope);
      case 'movement-summary':
        return this.movementSummary(query, scope);
      case 'item-card':
        return this.itemCard(query, scope);
      case 'expiry':
        return this.batchReport('expiry', query, scope);
      case 'batches':
        return this.batchReport('batches', query, scope);
      case 'dead-stock':
        return this.deadStock(query, scope);
      case 'shortages':
        return this.shortages(query, scope);
      case 'manual-adjustments':
        return this.manualAdjustments(query, scope);
      case 'count-variances':
        return this.countVariances(query, scope);
      default:
        throw new NotFoundException({
          code: 'REPORT_NOT_FOUND',
          message: `There is no inventory report '${slug}'.`,
        });
    }
  }

  /* 1. stock balances */
  private async stockBalances(
    query: InventoryHubQueryDto,
    scope: DataScope,
  ): Promise<InventoryHubReport> {
    const w = this.where(query, scope, { move: 'm', item: 'i' });
    const asOf = query.as_of
      ? ` AND m.server_received_at < ${lit(query.as_of, 'as_of')} + 1`
      : '';
    const having =
      query.hide_zero === true ? 'HAVING SUM(m.qty_signed) <> 0' : '';
    const rows = await this.rows<InventoryHubRow>(
      `SELECT i.sku, i.name AS item, u.code AS uom, wh.name AS warehouse,
              SUM(m.qty_signed)::numeric(18,4)::text AS qty,
              i.moving_avg_cost::numeric(18,4)::text AS avg_cost,
              (SUM(m.qty_signed) * i.moving_avg_cost)::numeric(18,4)::text AS value
         FROM app.inv_stock_movements m
         JOIN app.inv_items i ON i.id = m.item_id
         JOIN app.uom_units u ON u.id = i.base_uom_id
         JOIN app.warehouses wh ON wh.id = m.warehouse_id
        WHERE true ${w.sql}${asOf}
        GROUP BY i.id, i.sku, i.name, i.moving_avg_cost, u.code, wh.id, wh.name
        ${having}
        ORDER BY i.name, wh.name`,
      w.params,
    );

    return this.finish(
      'stock-balances',
      'أرصدة المخزون',
      'Stock balances',
      query,
      [
        col('sku', 'الرمز', 'SKU'),
        col('item', 'الصنف', 'Item'),
        col('uom', 'الوحدة', 'Unit'),
        col('warehouse', 'المستودع', 'Warehouse'),
        col('qty', 'الكمية', 'Quantity', 'number'),
        col('avg_cost', 'متوسط التكلفة', 'Average cost', 'money'),
        col('value', 'القيمة', 'Value', 'money'),
      ],
      rows,
      { value: this.total(rows, 'value') },
    );
  }

  /* 2. movement summary per item */
  private async movementSummary(
    query: InventoryHubQueryDto,
    scope: DataScope,
  ): Promise<InventoryHubReport> {
    if (!query.from || !query.to) {
      throw new BadRequestException({
        code: 'INVALID_FILTER',
        filter: 'from',
        message: 'from and to are required.',
      });
    }

    const from = lit(query.from, 'from');
    const to = lit(query.to, 'to');
    const w = this.where(query, scope, { move: 'm', item: 'i' });
    const inPeriod = `m.server_received_at >= ${from} AND m.server_received_at < ${to} + 1`;
    /* a transfer moves stock between warehouses: it counts as in/out only when one warehouse is selected */
    const noTransfer = query.warehouse_id
      ? ''
      : " AND m.movement_type <> 'transfer'";
    const rows = await this.rows<InventoryHubRow>(
      `SELECT i.sku, i.name AS item, u.code AS uom,
              SUM(CASE WHEN m.server_received_at < ${from} THEN m.qty_signed ELSE 0 END)::numeric(18,4)::text AS opening,
              SUM(CASE WHEN ${inPeriod} AND m.qty_signed > 0${noTransfer} THEN m.qty_signed ELSE 0 END)::numeric(18,4)::text AS qty_in,
              SUM(CASE WHEN ${inPeriod} AND m.qty_signed < 0${noTransfer} THEN -m.qty_signed ELSE 0 END)::numeric(18,4)::text AS qty_out,
              SUM(CASE WHEN ${inPeriod} THEN m.qty_signed ELSE 0 END)::numeric(18,4)::text AS net,
              SUM(m.qty_signed)::numeric(18,4)::text AS closing
         FROM app.inv_stock_movements m
         JOIN app.inv_items i ON i.id = m.item_id
         JOIN app.uom_units u ON u.id = i.base_uom_id
        WHERE m.server_received_at < ${to} + 1 ${w.sql}
        GROUP BY i.id, i.sku, i.name, u.code
        ${query.hide_zero === true ? 'HAVING SUM(m.qty_signed) <> 0 OR SUM(CASE WHEN ' + inPeriod + ' THEN 1 ELSE 0 END) > 0' : ''}
        ORDER BY i.name`,
      w.params,
    );

    return this.finish(
      'movement-summary',
      'ملخص حركة الأصناف',
      'Item movement summary',
      query,
      [
        col('sku', 'الرمز', 'SKU'),
        col('item', 'الصنف', 'Item'),
        col('uom', 'الوحدة', 'Unit'),
        col('opening', 'الرصيد الافتتاحي', 'Opening', 'number'),
        col('qty_in', 'الوارد', 'In', 'number'),
        col('qty_out', 'الصادر', 'Out', 'number'),
        col('net', 'الصافي', 'Net', 'number'),
        col('closing', 'الرصيد الختامي', 'Closing', 'number'),
      ],
      rows,
      null,
    );
  }

  /* 3. item card (ledger of one item with a running balance) */
  private async itemCard(
    query: InventoryHubQueryDto,
    scope: DataScope,
  ): Promise<InventoryHubReport> {
    if (!query.item_id) {
      throw new BadRequestException({
        code: 'INVALID_FILTER',
        filter: 'item_id',
        message: 'item_id is required for the item card.',
      });
    }

    const w = this.where({ ...query, search: undefined }, scope, {
      move: 'm',
      item: 'i',
    });
    const from = query.from ? lit(query.from, 'from') : null;
    const to = query.to ? lit(query.to, 'to') : null;
    const outer = [from ? `x.at >= ${from}` : '', to ? `x.at < ${to} + 1` : '']
      .filter((c) => c !== '')
      .join(' AND ');
    const lines = await this.rows<InventoryHubRow>(
      `SELECT * FROM (
         SELECT to_char(m.server_received_at, 'YYYY-MM-DD HH24:MI') AS at_text, m.server_received_at AS at,
                m.movement_type AS type, m.source_type AS source, wh.name AS warehouse,
                CASE WHEN m.qty_signed > 0 THEN m.qty_signed ELSE 0 END::numeric(18,4)::text AS qty_in,
                CASE WHEN m.qty_signed < 0 THEN -m.qty_signed ELSE 0 END::numeric(18,4)::text AS qty_out,
                SUM(m.qty_signed) OVER (ORDER BY m.server_received_at, m.created_at, m.id)::numeric(18,4)::text AS balance,
                m.unit_cost::numeric(18,4)::text AS unit_cost, m.reason AS reason, i.name AS item
           FROM app.inv_stock_movements m
           JOIN app.inv_items i ON i.id = m.item_id
           JOIN app.warehouses wh ON wh.id = m.warehouse_id
          WHERE true ${w.sql}
       ) x ${outer ? `WHERE ${outer}` : ''} ORDER BY x.at`,
      w.params,
    );
    const rows: InventoryHubRow[] = lines.map((r) => ({
      ...r,
      at: r.at_text ?? null,
    }));

    return this.finish(
      'item-card',
      'كرت الصنف',
      'Item card',
      query,
      [
        col('at', 'التاريخ', 'Date'),
        col('type', 'نوع الحركة', 'Movement'),
        col('source', 'المصدر', 'Source'),
        col('warehouse', 'المستودع', 'Warehouse'),
        col('qty_in', 'وارد', 'In', 'number'),
        col('qty_out', 'صادر', 'Out', 'number'),
        col('balance', 'الرصيد', 'Balance', 'number'),
        col('unit_cost', 'التكلفة', 'Unit cost', 'money'),
        col('reason', 'السبب', 'Reason'),
      ],
      rows,
      {
        qty_in: this.total(rows, 'qty_in'),
        qty_out: this.total(rows, 'qty_out'),
      },
    );
  }

  /* 4. expiry   5. batches */
  private async batchReport(
    kind: 'expiry' | 'batches',
    query: InventoryHubQueryDto,
    scope: DataScope,
  ): Promise<InventoryHubReport> {
    const w = this.where(query, scope, { move: 'm', item: 'i' });
    const days = query.days ?? 30;
    const filter =
      kind === 'expiry'
        ? `AND b.expiry_date <= CURRENT_DATE + ${String(Math.trunc(days))}`
        : query.status === 'blocked'
          ? 'AND b.is_blocked'
          : query.status === 'expired'
            ? 'AND b.expiry_date < CURRENT_DATE'
            : '';
    const rows = await this.rows<InventoryHubRow>(
      `SELECT b.batch_no, i.sku, i.name AS item, wh.name AS warehouse,
              to_char(b.expiry_date, 'YYYY-MM-DD') AS expiry_date,
              (b.expiry_date - CURRENT_DATE) AS days_left,
              SUM(m.qty_signed)::numeric(18,4)::text AS remaining,
              (SUM(m.qty_signed) * COALESCE(b.unit_cost, i.moving_avg_cost))::numeric(18,4)::text AS value,
              CASE WHEN b.is_blocked THEN 'blocked' WHEN b.expiry_date < CURRENT_DATE THEN 'expired' ELSE 'ok' END AS status
         FROM app.inv_batches b
         JOIN app.inv_items i ON i.id = b.item_id
         JOIN app.inv_stock_movements m ON m.batch_id = b.id
         JOIN app.warehouses wh ON wh.id = m.warehouse_id
        WHERE true ${w.sql} ${filter}
        GROUP BY b.id, i.id, i.sku, i.name, i.moving_avg_cost, wh.id, wh.name
       HAVING SUM(m.qty_signed) > 0
        ORDER BY b.expiry_date, i.name`,
      w.params,
    );

    return this.finish(
      kind,
      kind === 'expiry' ? 'تقرير انتهاء الصلاحية' : 'الدفعات (اللوطات)',
      kind === 'expiry' ? 'Expiry report' : 'Batches (lots)',
      query,
      [
        col('batch_no', 'رقم الدفعة', 'Batch no.'),
        col('sku', 'الرمز', 'SKU'),
        col('item', 'الصنف', 'Item'),
        col('warehouse', 'المستودع', 'Warehouse'),
        col('expiry_date', 'تاريخ الانتهاء', 'Expiry date', 'date'),
        col('days_left', 'الأيام المتبقية', 'Days left', 'integer'),
        col('remaining', 'المتبقي', 'Remaining', 'number'),
        col('value', 'القيمة', 'Value', 'money'),
        col('status', 'الحالة', 'Status'),
      ],
      rows,
      { value: this.total(rows, 'value') },
    );
  }

  /* 6. dead stock */
  private async deadStock(
    query: InventoryHubQueryDto,
    scope: DataScope,
  ): Promise<InventoryHubReport> {
    const w = this.where(query, scope, { move: 'm', item: 'i' });
    const days = Math.trunc(query.days ?? 90);
    const rows = await this.rows<InventoryHubRow>(
      `SELECT i.sku, i.name AS item, u.code AS uom,
              SUM(m.qty_signed)::numeric(18,4)::text AS qty,
              (SUM(m.qty_signed) * i.moving_avg_cost)::numeric(18,4)::text AS value,
              to_char(MAX(CASE WHEN m.movement_type IN ('issue', 'waste') THEN m.server_received_at END), 'YYYY-MM-DD') AS last_issue,
              (CURRENT_DATE - MAX(CASE WHEN m.movement_type IN ('issue', 'waste') THEN m.server_received_at END)::date) AS days_idle
         FROM app.inv_stock_movements m
         JOIN app.inv_items i ON i.id = m.item_id
         JOIN app.uom_units u ON u.id = i.base_uom_id
        WHERE i.status = 'active' ${w.sql}
        GROUP BY i.id, i.sku, i.name, i.moving_avg_cost, u.code
       HAVING SUM(m.qty_signed) > 0
          AND COALESCE(MAX(CASE WHEN m.movement_type IN ('issue', 'waste') THEN m.server_received_at END), TIMESTAMPTZ '1900-01-01') < now() - INTERVAL '${String(days)} days'
        ORDER BY SUM(m.qty_signed) * i.moving_avg_cost DESC`,
      w.params,
    );

    return this.finish(
      'dead-stock',
      'المواد الراكدة',
      'Dead stock',
      query,
      [
        col('sku', 'الرمز', 'SKU'),
        col('item', 'الصنف', 'Item'),
        col('uom', 'الوحدة', 'Unit'),
        col('qty', 'الكمية', 'Quantity', 'number'),
        col('value', 'القيمة', 'Value', 'money'),
        col('last_issue', 'آخر صرف', 'Last issue', 'date'),
        col('days_idle', 'أيام الركود', 'Days idle', 'integer'),
      ],
      rows,
      { value: this.total(rows, 'value') },
    );
  }

  /* 7. shortages (at or below the reorder level) */
  private async shortages(
    query: InventoryHubQueryDto,
    scope: DataScope,
  ): Promise<InventoryHubReport> {
    /* the scope sits in the JOIN so items without any movement still show (balance 0) */
    const w = this.where({ ...query, search: undefined }, scope, {
      move: 'm',
      item: 'i',
    });
    const search =
      query.search && query.search.trim() !== ''
        ? ' AND (i.name ILIKE ? OR i.sku ILIKE ?)'
        : '';
    const searchParams =
      query.search && query.search.trim() !== ''
        ? [`%${query.search.trim()}%`, `%${query.search.trim()}%`]
        : [];
    const rows = await this.rows<InventoryHubRow>(
      `SELECT i.sku, i.name AS item, u.code AS uom,
              COALESCE(SUM(m.qty_signed), 0)::numeric(18,4)::text AS qty,
              i.reorder_level::numeric(18,4)::text AS reorder_level,
              (i.reorder_level - COALESCE(SUM(m.qty_signed), 0))::numeric(18,4)::text AS shortage,
              COALESCE(i.reorder_qty, 0)::numeric(18,4)::text AS reorder_qty
         FROM app.inv_items i
         JOIN app.uom_units u ON u.id = i.base_uom_id
         LEFT JOIN app.inv_stock_movements m ON m.item_id = i.id ${w.sql}
        WHERE i.status = 'active' AND i.reorder_level IS NOT NULL${search}
        GROUP BY i.id, i.sku, i.name, i.reorder_level, i.reorder_qty, u.code
       HAVING COALESCE(SUM(m.qty_signed), 0) <= i.reorder_level
        ORDER BY (i.reorder_level - COALESCE(SUM(m.qty_signed), 0)) DESC`,
      [...w.params, ...searchParams],
    );

    return this.finish(
      'shortages',
      'نواقص المخزون',
      'Stock shortages',
      query,
      [
        col('sku', 'الرمز', 'SKU'),
        col('item', 'الصنف', 'Item'),
        col('uom', 'الوحدة', 'Unit'),
        col('qty', 'الرصيد', 'On hand', 'number'),
        col('reorder_level', 'حد إعادة الطلب', 'Reorder level', 'number'),
        col('shortage', 'النقص', 'Shortage', 'number'),
        col('reorder_qty', 'كمية الطلب المقترحة', 'Suggested order', 'number'),
      ],
      rows,
      null,
    );
  }

  /* 8. manual adjustments (adjustment and waste movements) */
  private async manualAdjustments(
    query: InventoryHubQueryDto,
    scope: DataScope,
  ): Promise<InventoryHubReport> {
    const w = this.where(query, scope, { move: 'm', item: 'i' });
    const range = [
      query.from
        ? ` AND m.server_received_at >= ${lit(query.from, 'from')}`
        : '',
      query.to ? ` AND m.server_received_at < ${lit(query.to, 'to')} + 1` : '',
    ].join('');
    const rows = await this.rows<InventoryHubRow>(
      `SELECT to_char(m.server_received_at, 'YYYY-MM-DD HH24:MI') AS at, m.movement_type AS type, m.source_type AS source,
              i.sku, i.name AS item, wh.name AS warehouse,
              m.qty_signed::numeric(18,4)::text AS qty,
              COALESCE(m.total_cost, 0)::numeric(18,4)::text AS value,
              m.reason AS reason, COALESCE(u.full_name, '') AS by_user
         FROM app.inv_stock_movements m
         JOIN app.inv_items i ON i.id = m.item_id
         JOIN app.warehouses wh ON wh.id = m.warehouse_id
         LEFT JOIN app.sec_users u ON u.id = m.created_by
        WHERE m.movement_type IN ('adjustment', 'waste') ${w.sql}${range}
        ORDER BY m.server_received_at DESC`,
      w.params,
    );

    return this.finish(
      'manual-adjustments',
      'التسويات اليدوية',
      'Manual adjustments',
      query,
      [
        col('at', 'التاريخ', 'Date'),
        col('type', 'النوع', 'Type'),
        col('source', 'المصدر', 'Source'),
        col('sku', 'الرمز', 'SKU'),
        col('item', 'الصنف', 'Item'),
        col('warehouse', 'المستودع', 'Warehouse'),
        col('qty', 'الكمية', 'Quantity', 'number'),
        col('value', 'القيمة', 'Value', 'money'),
        col('reason', 'السبب', 'Reason'),
        col('by_user', 'المستخدم', 'User'),
      ],
      rows,
      { value: this.total(rows, 'value') },
    );
  }

  /* 9. stock count variances */
  private async countVariances(
    query: InventoryHubQueryDto,
    scope: DataScope,
  ): Promise<InventoryHubReport> {
    const b = this.branch('c.branch_id', scope, query.branch_id);
    let sql = b.sql;
    const params = [...b.params];

    if (query.warehouse_id) {
      sql += ' AND c.warehouse_id = ?';
      params.push(query.warehouse_id);
    }

    if (query.item_id) {
      sql += ' AND l.item_id = ?';
      params.push(query.item_id);
    }

    if (query.status) {
      sql += ' AND c.status = ?';
      params.push(query.status);
    }

    if (query.from) sql += ` AND c.created_at >= ${lit(query.from, 'from')}`;

    if (query.to) sql += ` AND c.created_at < ${lit(query.to, 'to')} + 1`;

    const rows = await this.rows<InventoryHubRow>(
      `SELECT c.count_number, to_char(c.created_at, 'YYYY-MM-DD') AS count_date, c.status, wh.name AS warehouse,
              i.sku, i.name AS item,
              l.expected_qty::numeric(18,4)::text AS expected_qty,
              l.counted_qty::numeric(18,4)::text AS counted_qty,
              l.variance_qty::numeric(18,4)::text AS variance_qty,
              COALESCE(l.variance_value, 0)::numeric(18,4)::text AS variance_value
         FROM app.inv_stock_count_lines l
         JOIN app.inv_stock_counts c ON c.id = l.count_id
         JOIN app.inv_items i ON i.id = l.item_id
         JOIN app.warehouses wh ON wh.id = c.warehouse_id
        WHERE l.variance_qty IS NOT NULL AND l.variance_qty <> 0 ${sql}
        ORDER BY c.created_at DESC, i.name`,
      params,
    );

    return this.finish(
      'count-variances',
      'فروقات الجرد',
      'Stock count variances',
      query,
      [
        col('count_number', 'رقم الجرد', 'Count no.'),
        col('count_date', 'التاريخ', 'Date', 'date'),
        col('status', 'الحالة', 'Status'),
        col('warehouse', 'المستودع', 'Warehouse'),
        col('sku', 'الرمز', 'SKU'),
        col('item', 'الصنف', 'Item'),
        col('expected_qty', 'المتوقع', 'Expected', 'number'),
        col('counted_qty', 'المعدود', 'Counted', 'number'),
        col('variance_qty', 'الفرق', 'Variance', 'number'),
        col('variance_value', 'قيمة الفرق', 'Variance value', 'money'),
      ],
      rows,
      { variance_value: this.total(rows, 'variance_value') },
    );
  }
}
