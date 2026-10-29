import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { applyBranchScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';

import type {
  PurchaseRequestLineRow,
  PurchaseRequestLineView,
  PurchaseRequestListFilters,
  PurchaseRequestListItem,
  PurchaseRequestRow,
  RequestLineInsert,
} from './purchase-requests.types';

const APP = 'app';

type Db = Knex | Knex.Transaction;

export interface ReorderAlertSource {
  id: string;
  item_id: string;
  branch_id: string | null;
  status: string;
  current_qty: string;
  reorder_level: string;
  reorder_qty: string | null;
  reorder_uom_id: string | null;
  base_uom_id: string;
}

const LIST_SELECT = [
  'r.*',
  'b.name as branch_name',
  'w.name as warehouse_name',
  'cu.full_name as created_by_name',
  'po.po_number as converted_order_number',
];

@Injectable()
export class PurchaseRequestsRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  get db(): Knex {
    return this.databaseService.getConnection();
  }

  transaction<T>(handler: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
    return this.db.transaction(handler);
  }

  async branchExists(id: string, db: Db = this.db): Promise<boolean> {
    const row = await db<{ id: string }>('branches')
      .withSchema(APP)
      .select('id')
      .where({ id })
      .first();

    return Boolean(row);
  }

  async insert(
    trx: Knex.Transaction,
    data: Record<string, unknown>,
  ): Promise<PurchaseRequestRow> {
    const [row] = await trx('pur_purchase_requests')
      .withSchema(APP)
      .insert(data)
      .returning<PurchaseRequestRow[]>('*');

    return row;
  }

  async update(
    trx: Knex.Transaction,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await trx('pur_purchase_requests')
      .withSchema(APP)
      .where({ id })
      .update({ ...data, updated_at: new Date() });
  }

  findById(
    id: string,
    db: Db = this.db,
  ): Promise<PurchaseRequestRow | undefined> {
    return db<PurchaseRequestRow>('pur_purchase_requests')
      .withSchema(APP)
      .where({ id })
      .first();
  }

  lockById(
    trx: Knex.Transaction,
    id: string,
  ): Promise<PurchaseRequestRow | undefined> {
    return trx<PurchaseRequestRow>('pur_purchase_requests')
      .withSchema(APP)
      .where({ id })
      .forUpdate()
      .first();
  }

  private baseView(db: Db = this.db): Knex.QueryBuilder {
    return db
      .from(`${APP}.pur_purchase_requests as r`)
      .leftJoin(`${APP}.branches as b`, 'b.id', 'r.branch_id')
      .leftJoin(`${APP}.warehouses as w`, 'w.id', 'r.warehouse_id')
      .leftJoin(`${APP}.sec_users as cu`, 'cu.id', 'r.created_by')
      .leftJoin(
        `${APP}.pur_purchase_orders as po`,
        'po.id',
        'r.converted_order_id',
      );
  }

  findView(id: string): Promise<PurchaseRequestListItem | undefined> {
    return this.baseView()
      .select<PurchaseRequestListItem[]>([
        ...LIST_SELECT,
        this.db.raw(
          `(SELECT COUNT(*)::int FROM ${APP}.pur_purchase_request_lines x WHERE x.request_id = r.id) AS line_count`,
        ),
      ])
      .where('r.id', id)
      .first();
  }

  private filtered(
    query: Knex.QueryBuilder,
    filters: PurchaseRequestListFilters,
    scope: DataScope,
  ): Knex.QueryBuilder {
    applyBranchScope(query, 'r.branch_id', scope);

    if (filters.status) void query.where('r.status', filters.status);
    if (filters.branch_id) void query.where('r.branch_id', filters.branch_id);
    if (filters.source) void query.where('r.source', filters.source);
    if (filters.from) void query.where('r.created_at', '>=', filters.from);
    if (filters.to) {
      void query.whereRaw("r.created_at < (?::date + interval '1 day')", [
        filters.to,
      ]);
    }
    if (filters.search) {
      void query.whereILike('r.request_number', `%${filters.search}%`);
    }

    return query;
  }

  async list(
    filters: PurchaseRequestListFilters,
    scope: DataScope,
  ): Promise<{ items: PurchaseRequestListItem[]; total: number }> {
    const items = await this.filtered(this.baseView(), filters, scope)
      .select<PurchaseRequestListItem[]>([
        ...LIST_SELECT,
        this.db.raw(
          `(SELECT COUNT(*)::int FROM ${APP}.pur_purchase_request_lines x WHERE x.request_id = r.id) AS line_count`,
        ),
      ])
      .orderBy('r.created_at', 'desc')
      .limit(filters.limit)
      .offset((filters.page - 1) * filters.limit);

    const count = await this.filtered(
      this.db.from(`${APP}.pur_purchase_requests as r`),
      filters,
      scope,
    )
      .count<{ total: string }[]>({ total: 'r.id' })
      .first();

    return { items, total: Number(count?.total ?? 0) };
  }

  findLines(id: string, db: Db = this.db): Promise<PurchaseRequestLineRow[]> {
    return db<PurchaseRequestLineRow>('pur_purchase_request_lines')
      .withSchema(APP)
      .where({ request_id: id })
      .orderBy('line_no', 'asc');
  }

  findLineViews(id: string): Promise<PurchaseRequestLineView[]> {
    return this.db
      .from(`${APP}.pur_purchase_request_lines as l`)
      .join(`${APP}.inv_items as i`, 'i.id', 'l.item_id')
      .join(`${APP}.uom_units as u`, 'u.id', 'l.uom_id')
      .select<PurchaseRequestLineView[]>([
        'l.*',
        'i.sku as item_sku',
        'i.name as item_name',
        'u.code as uom_code',
        'u.symbol as uom_symbol',
      ])
      .where('l.request_id', id)
      .orderBy('l.line_no', 'asc');
  }

  async replaceLines(
    trx: Knex.Transaction,
    requestId: string,
    lines: RequestLineInsert[],
  ): Promise<void> {
    await trx('pur_purchase_request_lines')
      .withSchema(APP)
      .where({ request_id: requestId })
      .delete();

    if (lines.length > 0) {
      await trx('pur_purchase_request_lines')
        .withSchema(APP)
        .insert(lines.map((line) => ({ ...line, request_id: requestId })));
    }
  }

  /* ------------------------------ reorder alerts ------------------ */

  findAlert(
    id: string,
    db: Db = this.db,
  ): Promise<ReorderAlertSource | undefined> {
    return db
      .from(`${APP}.inv_reorder_alerts as a`)
      .join(`${APP}.inv_items as i`, 'i.id', 'a.item_id')
      .select<ReorderAlertSource[]>([
        'a.id',
        'a.item_id',
        'a.branch_id',
        'a.status',
        'a.current_qty',
        'a.reorder_level',
        'i.reorder_qty',
        'i.reorder_uom_id',
        'i.base_uom_id',
      ])
      .where('a.id', id)
      .first();
  }

  async liveRequestForAlert(
    trx: Knex.Transaction,
    alertId: string,
  ): Promise<string | null> {
    const row = await trx('pur_purchase_requests')
      .withSchema(APP)
      .select('request_number')
      .where({ reorder_alert_id: alertId })
      .whereNot('status', 'cancelled')
      .first<{ request_number: string } | undefined>();

    return row?.request_number ?? null;
  }
}
