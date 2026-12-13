import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import type { DataScope } from '../../auth/authorization/data-scope';
import { DatabaseService } from '../../database/database.service';
import { ActivationGuardService } from '../glue/activation-guard.service';
import { NumberingGlueService } from '../glue/numbering-glue.service';
import { fetchRestaurantToday } from '../inventory/batches/batch-status';

import type {
  BatchTraceRow,
  ControlTowerSummary,
  InTransitRow,
  Transfer,
  TransferEvent,
  TransferLine,
  TransferLineView,
  TransferListFilters,
  TransferTemplate,
  TransferView,
  TransitPartRow,
  TrfBatchRow,
  TrfItemRow,
  TrfLocationRow,
  SourceStockItem,
  TrfWarehouseRow,
  Voucher,
  VoucherLineView,
  VoucherType,
} from './transfers.types';

const APP_SCHEMA = 'app';
const TRANSFERS = 'trf_transfers';
const LINES = 'trf_transfer_lines';
const VOUCHERS = 'trf_vouchers';
const VOUCHER_LINES = 'trf_voucher_lines';
const EVENTS = 'trf_transfer_events';
const TEMPLATES = 'trf_templates';

/*
 * Quantity still in transit for a line, per batch (vouchers: GIV adds,
 * GRV / RTV / WOF take away).
 */
const TRANSIT_SIGN_SQL = `CASE v.voucher_type WHEN 'GIV' THEN vl.qty WHEN 'REV' THEN 0 ELSE -vl.qty END`;

interface CountRow {
  count: string | number;
}

interface SumRow {
  qty: string | null;
}

interface SequenceRow {
  last_no: number;
}

interface BranchCodeRow {
  id: string;
  code: string;
}

interface TransitWarehouseRow {
  id: string;
  shelf_id: string | null;
}

interface GroupRow {
  voucher_type: string;
  movement_group_id: string;
}

interface IdRow {
  id: string;
  movement_group_id: string | null;
}

interface EntryRow {
  id: string;
  entry_number: string;
  source_event_id: string;
}

export interface StatusCountRow {
  status: string;
  count: string | number;
}

export interface MetricsRow {
  transfers_total: string | number;
  avg_approval_hours: string | null;
  avg_transit_hours: string | null;
  avg_cycle_hours: string | null;
  requested_qty: string | null;
  issued_qty: string | null;
  received_qty: string | null;
  returned_qty: string | null;
  written_off_qty: string | null;
}

export interface MetricsFilters {
  branch_id?: string;
  date_from?: string;
  date_to?: string;
}

/*
 * A transfer is visible when its source OR destination branch is in the
 * user's data scope (NULL branch = parent, tenant scope only).
 */
export function applyTransferScope(
  query: Knex.QueryBuilder,
  alias: string,
  scope: DataScope,
): void {
  const source = `${alias}.source_branch_id`;
  const destination = `${alias}.destination_branch_id`;

  if (scope.all_branches) {
    const excluded = scope.excluded_branch_ids;

    if (excluded.length > 0) {
      void query.where((outer) => {
        void outer
          .where((inner) => {
            void inner.whereNull(source).orWhereNotIn(source, excluded);
          })
          .orWhere((inner) => {
            void inner
              .whereNull(destination)
              .orWhereNotIn(destination, excluded);
          });
      });
    }

    return;
  }

  const ids = scope.branch_ids;

  void query.where((outer) => {
    void outer.whereIn(source, ids).orWhereIn(destination, ids);
  });
}

@Injectable()
export class TransfersRepository {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly numberingGlue: NumberingGlueService,
    private readonly activationGuard: ActivationGuardService,
  ) {}

  private get knex(): Knex {
    return this.databaseService.getConnection();
  }

  get db(): Knex {
    return this.databaseService.getConnection();
  }

  transaction<T>(handler: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
    return this.knex.transaction(handler);
  }

  /*
   * BR-TRF-13 / 14 — gapless number per document type and branch: the
   * counter row is locked by the UPSERT and rolled back with the
   * transaction. Format: GIV-BR01-000001 (parent: HQ).
   */
  async nextNumber(
    trx: Knex.Transaction,
    docType: VoucherType,
    branchId: string | null,
  ): Promise<string> {
    /* Z1_GLUE: the transfer request (TRQ) is the "warehouse transfer" document of the numbering settings */
    if (docType === 'TRQ') {
      await this.activationGuard.assert(branchId, 'TRF', null, trx);

      return this.numberingGlue.issue(trx, 'inv_transfer', null, () =>
        this.legacyNextNumber(trx, docType, branchId),
      );
    }

    return this.legacyNextNumber(trx, docType, branchId);
  }

  private async legacyNextNumber(
    trx: Knex.Transaction,
    docType: VoucherType,
    branchId: string | null,
  ): Promise<string> {
    const result = await trx.raw<{ rows: SequenceRow[] }>(
      `
      INSERT INTO ${APP_SCHEMA}.trf_document_sequences (doc_type, branch_key, last_no)
      VALUES (?, ?, 1)
      ON CONFLICT (doc_type, branch_key)
      DO UPDATE SET last_no = ${APP_SCHEMA}.trf_document_sequences.last_no + 1
      RETURNING last_no
      `,
      [docType, branchId ?? 'HQ'],
    );

    const next = Number(result.rows[0]?.last_no ?? 1);

    let code = 'HQ';

    if (branchId) {
      const branch = await trx<BranchCodeRow>('branches')
        .withSchema(APP_SCHEMA)
        .select('code')
        .where({ id: branchId })
        .first();

      code = branch?.code ?? 'BR';
    }

    return `${docType}-${code}-${String(next).padStart(6, '0')}`;
  }

  findWarehouse(
    id: string,
    trx?: Knex.Transaction,
  ): Promise<TrfWarehouseRow | undefined> {
    return (trx ?? this.knex)<TrfWarehouseRow>('warehouses')
      .withSchema(APP_SCHEMA)
      .select(
        'id',
        'code',
        'name',
        'branch_id',
        'status',
        'is_system',
        'storage_kind',
        'archived_at',
      )
      .where({ id })
      .first();
  }

  /*
   * The restaurant's in-transit system warehouse and its shelf.
   */
  async findTransitWarehouse(
    trx: Knex.Transaction,
  ): Promise<TransitWarehouseRow | undefined> {
    const rows: unknown = await trx
      .from(`${APP_SCHEMA}.warehouses as w`)
      .where('w.storage_kind', 'in_transit')
      .where('w.is_system', true)
      .select('w.id')
      .select(
        trx.raw(
          `(SELECT l.id FROM ${APP_SCHEMA}.whs_locations l
             WHERE l.warehouse_id = w.id AND l.is_active
             ORDER BY l.code LIMIT 1) AS shelf_id`,
        ),
      )
      .limit(1);

    return (rows as TransitWarehouseRow[])[0];
  }

  findItem(
    id: string,
    trx?: Knex.Transaction,
  ): Promise<TrfItemRow | undefined> {
    return (trx ?? this.knex)<TrfItemRow>('inv_items')
      .withSchema(APP_SCHEMA)
      .select('id', 'status', 'base_uom_id')
      .where({ id })
      .first();
  }

  findBatch(
    id: string,
    trx?: Knex.Transaction,
  ): Promise<TrfBatchRow | undefined> {
    return (trx ?? this.knex)<TrfBatchRow>('inv_batches')
      .withSchema(APP_SCHEMA)
      .select('id', 'item_id')
      .where({ id })
      .first();
  }

  findLocation(
    id: string,
    trx?: Knex.Transaction,
  ): Promise<TrfLocationRow | undefined> {
    return (trx ?? this.knex)<TrfLocationRow>('whs_locations')
      .withSchema(APP_SCHEMA)
      .select('id', 'warehouse_id', 'is_active')
      .where({ id })
      .first();
  }

  async insertTransfer(
    trx: Knex.Transaction,
    data: Record<string, unknown>,
  ): Promise<Transfer> {
    const rows: unknown = await trx(TRANSFERS)
      .withSchema(APP_SCHEMA)
      .insert(data)
      .returning('*');

    return (rows as Transfer[])[0];
  }

  findById(id: string): Promise<Transfer | undefined> {
    return this.knex<Transfer>(TRANSFERS)
      .withSchema(APP_SCHEMA)
      .where({ id })
      .first();
  }

  lockById(trx: Knex.Transaction, id: string): Promise<Transfer | undefined> {
    return trx<Transfer>(TRANSFERS)
      .withSchema(APP_SCHEMA)
      .where({ id })
      .forUpdate()
      .first();
  }

  async updateTransfer(
    trx: Knex.Transaction,
    id: string,
    changes: Record<string, unknown>,
  ): Promise<void> {
    await trx(TRANSFERS).withSchema(APP_SCHEMA).where({ id }).update(changes);
  }

  findLines(db: Knex, transferId: string): Promise<TransferLine[]> {
    return db<TransferLine>(LINES)
      .withSchema(APP_SCHEMA)
      .where({ transfer_id: transferId })
      .orderBy('line_no', 'asc');
  }

  async nextLineNo(trx: Knex.Transaction, transferId: string): Promise<number> {
    const rows = await trx(LINES)
      .withSchema(APP_SCHEMA)
      .where({ transfer_id: transferId })
      .max<{ max_no: number | null }[]>('line_no as max_no');

    return Number(rows[0]?.max_no ?? 0) + 1;
  }

  async insertLine(
    trx: Knex.Transaction,
    data: Record<string, unknown>,
  ): Promise<void> {
    await trx(LINES).withSchema(APP_SCHEMA).insert(data);
  }

  async updateLine(
    trx: Knex.Transaction,
    id: string,
    changes: Record<string, unknown>,
  ): Promise<void> {
    await trx(LINES).withSchema(APP_SCHEMA).where({ id }).update(changes);
  }

  async deleteLine(trx: Knex.Transaction, id: string): Promise<void> {
    await trx(LINES).withSchema(APP_SCHEMA).where({ id }).delete();
  }

  async clearReservations(
    trx: Knex.Transaction,
    transferId: string,
  ): Promise<void> {
    await trx(LINES)
      .withSchema(APP_SCHEMA)
      .where({ transfer_id: transferId })
      .update({ reserved_qty: 0 });
  }

  /*
   * BR-TRF-03 — quantity reserved by other submitted / approved
   * transfers from the same warehouse.
   */
  async sumReservedByOthers(
    trx: Knex.Transaction,
    warehouseId: string,
    itemId: string,
    excludeTransferId: string,
  ): Promise<string> {
    const rows = await trx
      .from(`${APP_SCHEMA}.${LINES} as l`)
      .join(`${APP_SCHEMA}.${TRANSFERS} as t`, 't.id', 'l.transfer_id')
      .where('t.source_warehouse_id', warehouseId)
      .where('l.item_id', itemId)
      .whereIn('t.status', ['pending_approval', 'approved'])
      .whereNot('t.id', excludeTransferId)
      .sum<SumRow[]>('l.reserved_qty as qty');

    return rows[0]?.qty ?? '0';
  }

  /*
   * Source-stock picker: active items with usable stock (as in
   * sumUsableStock) minus the reservations of open transfers, > 0.
   */
  async sourceStock(
    warehouseId: string,
    search: string | null,
    limit: number,
  ): Promise<SourceStockItem[]> {
    const knex = this.databaseService.getConnection();
    const today = await fetchRestaurantToday(knex);
    const term = search ? `%${search.replace(/[%_\\]/g, '\\$&')}%` : null;
    const result = await knex.raw<{ rows: SourceStockItem[] }>(
      `
      WITH usable AS (
        SELECT m.item_id, SUM(m.qty_signed) AS qty
          FROM ${APP_SCHEMA}.inv_stock_movements m
          LEFT JOIN ${APP_SCHEMA}.inv_batches b ON b.id = m.batch_id
         WHERE m.warehouse_id = ?
           AND (m.batch_id IS NULL
                OR (b.is_blocked = false AND b.expiry_date >= ?))
         GROUP BY m.item_id
      ),
      reserved AS (
        SELECT l.item_id, SUM(l.reserved_qty) AS qty
          FROM ${APP_SCHEMA}.${LINES} l
          JOIN ${APP_SCHEMA}.${TRANSFERS} t ON t.id = l.transfer_id
         WHERE t.source_warehouse_id = ?
           AND t.status IN ('pending_approval', 'approved')
         GROUP BY l.item_id
      )
      SELECT i.id AS item_id,
             i.sku,
             i.name,
             i.base_uom_id,
             u.code AS base_uom_code,
             u.name AS base_uom_name,
             to_char(u_q.available, 'FM999999999999990.0000') AS qty_available
        FROM usable
        JOIN ${APP_SCHEMA}.inv_items i ON i.id = usable.item_id
        JOIN ${APP_SCHEMA}.uom_units u ON u.id = i.base_uom_id
        LEFT JOIN reserved r ON r.item_id = usable.item_id
        CROSS JOIN LATERAL (
          SELECT usable.qty - COALESCE(r.qty, 0) AS available
        ) u_q
       WHERE i.status = 'active'
         AND u_q.available > 0
         AND (?::text IS NULL OR i.name ILIKE ? OR i.sku ILIKE ?)
       ORDER BY i.name
       LIMIT ?
      `,
      [warehouseId, today, warehouseId, term, term, term, limit],
    );

    return result.rows;
  }

  /*
   * Stock that can be transferred: not in blocked or expired batches.
   */
  async sumUsableStock(
    trx: Knex.Transaction,
    warehouseId: string,
    itemId: string,
    today: string,
    locationId: string | null,
    batchId: string | null,
  ): Promise<string> {
    const query = trx
      .from(`${APP_SCHEMA}.inv_stock_movements as m`)
      .leftJoin(`${APP_SCHEMA}.inv_batches as b`, 'b.id', 'm.batch_id')
      .where('m.warehouse_id', warehouseId)
      .where('m.item_id', itemId)
      .where((builder) => {
        void builder.whereNull('m.batch_id').orWhere((inner) => {
          void inner
            .where('b.is_blocked', false)
            .where('b.expiry_date', '>=', today);
        });
      });

    if (locationId) {
      void query.where('m.location_id', locationId);
    }

    if (batchId) {
      void query.where('m.batch_id', batchId);
    }

    const rows = await query.sum<SumRow[]>('m.qty_signed as qty');

    return rows[0]?.qty ?? '0';
  }

  async insertVoucher(
    trx: Knex.Transaction,
    data: Record<string, unknown>,
  ): Promise<Voucher> {
    const rows: unknown = await trx(VOUCHERS)
      .withSchema(APP_SCHEMA)
      .insert(data)
      .returning('*');

    return (rows as Voucher[])[0];
  }

  async insertVoucherLine(
    trx: Knex.Transaction,
    data: Record<string, unknown>,
  ): Promise<void> {
    await trx(VOUCHER_LINES).withSchema(APP_SCHEMA).insert(data);
  }

  /*
   * What is left in transit of a line, per batch, earliest expiry first.
   */
  async findTransitParts(
    trx: Knex.Transaction,
    transferLineId: string,
  ): Promise<TransitPartRow[]> {
    const rows: unknown = await trx
      .from(`${APP_SCHEMA}.${VOUCHER_LINES} as vl`)
      .join(`${APP_SCHEMA}.${VOUCHERS} as v`, 'v.id', 'vl.voucher_id')
      .leftJoin(`${APP_SCHEMA}.inv_batches as b`, 'b.id', 'vl.batch_id')
      .where('vl.transfer_line_id', transferLineId)
      .select('vl.batch_id')
      .select(trx.raw(`SUM(${TRANSIT_SIGN_SQL})::text AS qty`))
      .groupBy('vl.batch_id', 'b.expiry_date')
      .havingRaw(`SUM(${TRANSIT_SIGN_SQL}) > 0`)
      .orderByRaw('b.expiry_date ASC NULLS LAST');

    return rows as TransitPartRow[];
  }

  /*
   * Stock movement groups of a transfer, newest first (reversal order).
   */
  async findGroupsForReversal(
    trx: Knex.Transaction,
    transferId: string,
  ): Promise<GroupRow[]> {
    const rows: unknown = await trx
      .from(`${APP_SCHEMA}.${VOUCHER_LINES} as vl`)
      .join(`${APP_SCHEMA}.${VOUCHERS} as v`, 'v.id', 'vl.voucher_id')
      .where('v.transfer_id', transferId)
      .whereNot('v.voucher_type', 'REV')
      .whereNotNull('vl.movement_group_id')
      .select('v.voucher_type', 'vl.movement_group_id')
      .orderBy([
        { column: 'v.created_at', order: 'desc' },
        { column: 'vl.id', order: 'desc' },
      ]);

    return rows as GroupRow[];
  }

  async findMovementIdsOfGroup(
    trx: Knex.Transaction,
    movementGroupId: string,
  ): Promise<string[]> {
    const rows = await trx<IdRow>('inv_stock_movements')
      .withSchema(APP_SCHEMA)
      .select('id')
      .where({ movement_group_id: movementGroupId });

    return rows.map((row) => row.id);
  }

  async insertEvent(
    trx: Knex.Transaction,
    data: Record<string, unknown>,
  ): Promise<void> {
    await trx(EVENTS).withSchema(APP_SCHEMA).insert(data);
  }

  findEvents(transferId: string): Promise<TransferEvent[]> {
    return this.knex<TransferEvent>(EVENTS)
      .withSchema(APP_SCHEMA)
      .where({ transfer_id: transferId })
      .orderBy('created_at', 'asc');
  }

  findVouchers(transferId: string): Promise<Voucher[]> {
    return this.knex<Voucher>(VOUCHERS)
      .withSchema(APP_SCHEMA)
      .where({ transfer_id: transferId })
      .orderBy('created_at', 'asc');
  }

  async findVoucherLines(voucherIds: string[]): Promise<VoucherLineView[]> {
    if (voucherIds.length === 0) {
      return [];
    }

    const rows: unknown = await this.knex
      .from(`${APP_SCHEMA}.${VOUCHER_LINES} as vl`)
      .join(`${APP_SCHEMA}.${LINES} as tl`, 'tl.id', 'vl.transfer_line_id')
      .join(`${APP_SCHEMA}.inv_items as i`, 'i.id', 'tl.item_id')
      .leftJoin(`${APP_SCHEMA}.inv_batches as b`, 'b.id', 'vl.batch_id')
      .leftJoin(`${APP_SCHEMA}.whs_locations as l`, 'l.id', 'vl.location_id')
      .whereIn('vl.voucher_id', voucherIds)
      .select(
        'vl.*',
        'tl.item_id',
        'i.sku as item_sku',
        'i.name as item_name',
        'b.batch_no',
        'l.code as location_code',
      )
      .orderBy('vl.id', 'asc');

    return rows as VoucherLineView[];
  }

  async findEntriesForGroups(groupIds: string[]): Promise<EntryRow[]> {
    if (groupIds.length === 0) {
      return [];
    }

    const rows: unknown = await this.knex
      .from(`${APP_SCHEMA}.acc_journal_entries`)
      .where('source_module', 'INV')
      .whereIn('source_event_id', groupIds)
      .select('id', 'entry_number', 'source_event_id');

    return rows as EntryRow[];
  }

  async findViewById(id: string): Promise<TransferView | undefined> {
    const rows: unknown = await this.viewQuery().where('t.id', id).limit(1);

    return (rows as TransferView[])[0];
  }

  async findMany(
    filters: TransferListFilters,
    scope: DataScope,
  ): Promise<TransferView[]> {
    const query = this.viewQuery();

    this.applyFilters(query, filters, scope);

    const rows: unknown = await query
      .orderBy('t.created_at', 'desc')
      .limit(filters.limit)
      .offset(filters.offset);

    return rows as TransferView[];
  }

  async count(filters: TransferListFilters, scope: DataScope): Promise<number> {
    const query = this.knex.from(`${APP_SCHEMA}.${TRANSFERS} as t`);

    this.applyFilters(query, filters, scope);

    const rows = await query.count<CountRow[]>('* as count');

    return Number(rows[0]?.count ?? 0);
  }

  async countByStatus(
    filters: TransferListFilters,
    scope: DataScope,
  ): Promise<ControlTowerSummary[]> {
    const query = this.knex.from(`${APP_SCHEMA}.${TRANSFERS} as t`);

    this.applyFilters(query, { ...filters, status: undefined }, scope);

    const rows: unknown = await query
      .select('t.status')
      .count('* as count')
      .groupBy('t.status');

    return (rows as StatusCountRow[]).map((row) => ({
      status: row.status as ControlTowerSummary['status'],
      count: Number(row.count),
    }));
  }

  async findLineViews(transferId: string): Promise<TransferLineView[]> {
    const rows: unknown = await this.knex
      .from(`${APP_SCHEMA}.${LINES} as tl`)
      .join(`${APP_SCHEMA}.inv_items as i`, 'i.id', 'tl.item_id')
      .leftJoin(`${APP_SCHEMA}.uom_units as bu`, 'bu.id', 'i.base_uom_id')
      .leftJoin(`${APP_SCHEMA}.uom_units as eu`, 'eu.id', 'tl.uom_entered_id')
      .leftJoin(`${APP_SCHEMA}.inv_batches as b`, 'b.id', 'tl.batch_id')
      .leftJoin(
        `${APP_SCHEMA}.whs_locations as l`,
        'l.id',
        'tl.from_location_id',
      )
      .where('tl.transfer_id', transferId)
      .select(
        'tl.*',
        'i.sku as item_sku',
        'i.name as item_name',
        'i.base_uom_id',
        'bu.code as base_uom_code',
        'bu.name as base_uom_name',
        'eu.code as uom_entered_code',
        'eu.name as uom_entered_name',
        'b.batch_no',
        'l.code as from_location_code',
      )
      .orderBy('tl.line_no', 'asc');

    return rows as TransferLineView[];
  }

  async insertTemplate(
    data: Record<string, unknown>,
  ): Promise<TransferTemplate> {
    const rows: unknown = await this.knex(TEMPLATES)
      .withSchema(APP_SCHEMA)
      .insert(data)
      .returning('*');

    return (rows as TransferTemplate[])[0];
  }

  findTemplate(id: string): Promise<TransferTemplate | undefined> {
    return this.knex<TransferTemplate>(TEMPLATES)
      .withSchema(APP_SCHEMA)
      .where({ id })
      .first();
  }

  async findTemplates(): Promise<TransferTemplate[]> {
    const rows: unknown = await this.knex
      .from(`${APP_SCHEMA}.${TEMPLATES}`)
      .where('is_active', true)
      .orderBy('name', 'asc');

    return rows as TransferTemplate[];
  }

  async softDeleteTemplate(id: string, actorUserId: string): Promise<void> {
    await this.knex(TEMPLATES).withSchema(APP_SCHEMA).where({ id }).update({
      is_active: false,
      deleted_at: new Date(),
      deleted_by: actorUserId,
    });
  }

  /*
   * FR-TRF-008 — goods in transit per transfer line and batch.
   */
  async findInTransit(
    filters: { branch_id?: string; item_id?: string },
    scope: DataScope,
  ): Promise<InTransitRow[]> {
    const query = this.knex
      .from(`${APP_SCHEMA}.${VOUCHER_LINES} as vl`)
      .join(`${APP_SCHEMA}.${VOUCHERS} as v`, 'v.id', 'vl.voucher_id')
      .join(`${APP_SCHEMA}.${LINES} as tl`, 'tl.id', 'vl.transfer_line_id')
      .join(`${APP_SCHEMA}.${TRANSFERS} as t`, 't.id', 'tl.transfer_id')
      .join(`${APP_SCHEMA}.inv_items as i`, 'i.id', 'tl.item_id')
      .leftJoin(`${APP_SCHEMA}.inv_batches as b`, 'b.id', 'vl.batch_id')
      .whereIn('t.status', ['in_transit', 'received']);

    applyTransferScope(query, 't', scope);

    if (filters.branch_id) {
      const branchId = filters.branch_id;

      void query.where((builder) => {
        void builder
          .where('t.source_branch_id', branchId)
          .orWhere('t.destination_branch_id', branchId);
      });
    }

    if (filters.item_id) {
      void query.where('tl.item_id', filters.item_id);
    }

    const rows: unknown = await query
      .select(
        't.id as transfer_id',
        't.transfer_number',
        't.status',
        't.source_warehouse_id',
        't.destination_warehouse_id',
        't.source_branch_id',
        't.destination_branch_id',
        't.issued_at',
        't.expected_arrival_at',
        'tl.id as transfer_line_id',
        'tl.item_id',
        'i.sku as item_sku',
        'i.name as item_name',
        'vl.batch_id',
        'b.batch_no',
      )
      .select(this.knex.raw(`SUM(${TRANSIT_SIGN_SQL})::text AS qty`))
      .select(
        this.knex.raw(
          `SUM(${TRANSIT_SIGN_SQL} * COALESCE(vl.unit_cost, 0))::numeric(18,4)::text AS value`,
        ),
      )
      .groupBy('t.id', 'tl.id', 'i.id', 'vl.batch_id', 'b.batch_no')
      .havingRaw(`SUM(${TRANSIT_SIGN_SQL}) > 0`)
      .orderBy([
        { column: 't.issued_at', order: 'asc' },
        { column: 'tl.line_no', order: 'asc' },
      ]);

    return rows as InTransitRow[];
  }

  /*
   * FR-TRF-020 — where a batch went through transfers.
   */
  async findBatchTrace(
    batchId: string,
    scope: DataScope,
  ): Promise<BatchTraceRow[]> {
    const query = this.knex
      .from(`${APP_SCHEMA}.${VOUCHER_LINES} as vl`)
      .join(`${APP_SCHEMA}.${VOUCHERS} as v`, 'v.id', 'vl.voucher_id')
      .join(`${APP_SCHEMA}.${LINES} as tl`, 'tl.id', 'vl.transfer_line_id')
      .join(`${APP_SCHEMA}.${TRANSFERS} as t`, 't.id', 'tl.transfer_id')
      .where('vl.batch_id', batchId);

    applyTransferScope(query, 't', scope);

    const rows: unknown = await query
      .select(
        't.id as transfer_id',
        't.transfer_number',
        't.status as transfer_status',
        'v.id as voucher_id',
        'v.voucher_type',
        'v.voucher_number',
        'v.created_at as voucher_created_at',
        't.source_warehouse_id',
        't.destination_warehouse_id',
        'tl.item_id',
        'vl.batch_id',
        'vl.qty',
        'vl.location_id',
        'vl.variance_type',
      )
      .orderBy([
        { column: 'v.created_at', order: 'asc' },
        { column: 'vl.id', order: 'asc' },
      ]);

    return rows as BatchTraceRow[];
  }

  /*
   * FR-TRF-030 — KPIs over the transfers created in the period.
   */
  async findMetrics(
    filters: MetricsFilters,
    scope: DataScope,
  ): Promise<{ row: MetricsRow | undefined; byStatus: StatusCountRow[] }> {
    const base = (): Knex.QueryBuilder => {
      const query = this.knex.from(`${APP_SCHEMA}.${TRANSFERS} as t`);

      applyTransferScope(query, 't', scope);

      if (filters.branch_id) {
        const branchId = filters.branch_id;

        void query.where((builder) => {
          void builder
            .where('t.source_branch_id', branchId)
            .orWhere('t.destination_branch_id', branchId);
        });
      }

      if (filters.date_from) {
        void query.where('t.created_at', '>=', filters.date_from);
      }

      if (filters.date_to) {
        void query.whereRaw("t.created_at < (?::date + INTERVAL '1 day')", [
          filters.date_to,
        ]);
      }

      return query;
    };

    const hours = (from: string, to: string): string =>
      `ROUND(AVG(EXTRACT(EPOCH FROM (t.${to} - t.${from})) / 3600)::numeric, 2)::text`;

    const rows: unknown = await base()
      .leftJoin(
        this.knex
          .from(`${APP_SCHEMA}.${LINES}`)
          .select('transfer_id')
          .sum({
            requested_qty: 'requested_qty',
            issued_qty: 'issued_qty',
            received_qty: 'received_qty',
            returned_qty: 'returned_qty',
            written_off_qty: 'written_off_qty',
          })
          .groupBy('transfer_id')
          .as('q'),
        'q.transfer_id',
        't.id',
      )
      .select(this.knex.raw('COUNT(*) AS transfers_total'))
      .select(
        this.knex.raw(
          `${hours('submitted_at', 'approved_at')} AS avg_approval_hours`,
        ),
      )
      .select(
        this.knex.raw(
          `${hours('issued_at', 'received_at')} AS avg_transit_hours`,
        ),
      )
      .select(
        this.knex.raw(`${hours('created_at', 'closed_at')} AS avg_cycle_hours`),
      )
      .select(
        this.knex.raw(
          'COALESCE(SUM(q.requested_qty), 0)::text AS requested_qty',
        ),
      )
      .select(
        this.knex.raw('COALESCE(SUM(q.issued_qty), 0)::text AS issued_qty'),
      )
      .select(
        this.knex.raw('COALESCE(SUM(q.received_qty), 0)::text AS received_qty'),
      )
      .select(
        this.knex.raw('COALESCE(SUM(q.returned_qty), 0)::text AS returned_qty'),
      )
      .select(
        this.knex.raw(
          'COALESCE(SUM(q.written_off_qty), 0)::text AS written_off_qty',
        ),
      );

    const byStatus: unknown = await base()
      .select('t.status')
      .count('* as count')
      .groupBy('t.status');

    return {
      row: (rows as MetricsRow[])[0],
      byStatus: byStatus as StatusCountRow[],
    };
  }

  private viewQuery(): Knex.QueryBuilder {
    return this.knex
      .from(`${APP_SCHEMA}.${TRANSFERS} as t`)
      .join(`${APP_SCHEMA}.warehouses as sw`, 'sw.id', 't.source_warehouse_id')
      .join(
        `${APP_SCHEMA}.warehouses as dw`,
        'dw.id',
        't.destination_warehouse_id',
      )
      .select(
        't.*',
        'sw.code as source_warehouse_code',
        'sw.name as source_warehouse_name',
        'dw.code as destination_warehouse_code',
        'dw.name as destination_warehouse_name',
        this.knex.raw(
          `(SELECT COUNT(*)::int FROM ${APP_SCHEMA}.${LINES} x WHERE x.transfer_id = t.id) AS lines_count`,
        ),
      );
  }

  private applyFilters(
    query: Knex.QueryBuilder,
    filters: TransferListFilters,
    scope: DataScope,
  ): void {
    applyTransferScope(query, 't', scope);

    if (filters.status) {
      void query.where('t.status', filters.status);
    }

    if (filters.source_warehouse_id) {
      void query.where('t.source_warehouse_id', filters.source_warehouse_id);
    }

    if (filters.destination_warehouse_id) {
      void query.where(
        't.destination_warehouse_id',
        filters.destination_warehouse_id,
      );
    }

    if (filters.branch_id) {
      const branchId = filters.branch_id;

      void query.where((builder) => {
        void builder
          .where('t.source_branch_id', branchId)
          .orWhere('t.destination_branch_id', branchId);
      });
    }

    if (filters.search) {
      const pattern = `%${filters.search.replace(/[\\%_]/g, '\\$&')}%`;

      void query.whereRaw('t.transfer_number ILIKE ?', [pattern]);
    }

    /*
     * BR-TRF-11 — in transit for more than 24 h or past the expected
     * arrival.
     */
    if (filters.overdue_only) {
      void query.where('t.status', 'in_transit').where((builder) => {
        void builder
          .whereRaw('t.expected_arrival_at < now()')
          .orWhereRaw("t.issued_at < now() - INTERVAL '24 hours'");
      });
    }

    if (filters.created_by) {
      void query.where('t.created_by', filters.created_by);
    }
  }
}
