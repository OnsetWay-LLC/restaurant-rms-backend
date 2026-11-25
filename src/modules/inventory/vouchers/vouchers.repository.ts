import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { applyBranchScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { ActivationGuardService } from '../../glue/activation-guard.service';
import { NumberingGlueService } from '../../glue/numbering-glue.service';

import type {
  InventoryVoucher,
  InventoryVoucherLine,
  InventoryVoucherLineView,
  InventoryVoucherView,
  VoucherBatchRow,
  VoucherDirection,
  VoucherItemRow,
  VoucherListFilters,
  VoucherLocationRow,
  VoucherSupplierRow,
  VoucherType,
  VoucherWarehouseRow,
} from './vouchers.types';

const APP_SCHEMA = 'app';
const TYPES = 'inv_voucher_types';
const VOUCHERS = 'inv_vouchers';
const LINES = 'inv_voucher_lines';

interface CountRow {
  count: string | number;
}

interface SequenceRow {
  last_no: number;
}

interface BranchCodeRow {
  id: string;
  code: string;
}

interface MovementIdRow {
  id: string;
  movement_group_id: string | null;
}

interface EntryRow {
  id: string;
  entry_number: string;
  source_event_id: string;
}

interface MaxRow {
  max_no: string | number | null;
}

@Injectable()
export class VouchersRepository {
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
   * ---------- voucher types ----------
   */

  async findTypes(
    direction: VoucherDirection | undefined,
    includeInactive: boolean,
  ): Promise<VoucherType[]> {
    const query = this.knex.from(`${APP_SCHEMA}.${TYPES}`);

    if (direction) {
      void query.where('direction', direction);
    }

    if (!includeInactive) {
      void query.where('is_active', true);
    }

    const rows: unknown = await query.select('*').orderBy([
      { column: 'direction', order: 'asc' },
      { column: 'sort_order', order: 'asc' },
      { column: 'name', order: 'asc' },
    ]);

    return rows as VoucherType[];
  }

  findType(id: string): Promise<VoucherType | undefined> {
    return this.knex<VoucherType>(TYPES)
      .withSchema(APP_SCHEMA)
      .where({ id })
      .first();
  }

  findTypeByCode(code: string): Promise<VoucherType | undefined> {
    return this.knex<VoucherType>(TYPES)
      .withSchema(APP_SCHEMA)
      .where({ code })
      .first();
  }

  async nextCustomTypeNo(): Promise<number> {
    const result = await this.knex.raw<{ rows: MaxRow[] }>(`
      SELECT MAX(SUBSTRING(code FROM 8)::integer) AS max_no
        FROM ${APP_SCHEMA}.${TYPES}
       WHERE code ~ '^CUSTOM_[0-9]+$'
    `);

    return Number(result.rows[0]?.max_no ?? 0) + 1;
  }

  async insertType(data: Record<string, unknown>): Promise<VoucherType> {
    const rows: unknown = await this.knex(TYPES)
      .withSchema(APP_SCHEMA)
      .insert(data)
      .returning('*');

    return (rows as VoucherType[])[0];
  }

  async updateType(
    id: string,
    changes: Record<string, unknown>,
  ): Promise<VoucherType> {
    const rows: unknown = await this.knex(TYPES)
      .withSchema(APP_SCHEMA)
      .where({ id })
      .update(changes)
      .returning('*');

    return (rows as VoucherType[])[0];
  }

  async isTypeUsed(id: string): Promise<boolean> {
    const row = await this.knex(VOUCHERS)
      .withSchema(APP_SCHEMA)
      .select('id')
      .where({ voucher_type_id: id })
      .first<{ id: string } | undefined>();

    return row !== undefined;
  }

  /*
   * ---------- lookups ----------
   */

  findWarehouse(id: string): Promise<VoucherWarehouseRow | undefined> {
    return this.knex<VoucherWarehouseRow>('warehouses')
      .withSchema(APP_SCHEMA)
      .select('id', 'branch_id', 'status', 'is_system')
      .where({ id })
      .first();
  }

  findLocation(id: string): Promise<VoucherLocationRow | undefined> {
    return this.knex<VoucherLocationRow>('whs_locations')
      .withSchema(APP_SCHEMA)
      .select('id', 'warehouse_id')
      .where({ id })
      .first();
  }

  findItem(id: string): Promise<VoucherItemRow | undefined> {
    return this.knex<VoucherItemRow>('inv_items')
      .withSchema(APP_SCHEMA)
      .select('id', 'status')
      .where({ id })
      .first();
  }

  findBatch(id: string): Promise<VoucherBatchRow | undefined> {
    return this.knex<VoucherBatchRow>('inv_batches')
      .withSchema(APP_SCHEMA)
      .select('id', 'item_id')
      .where({ id })
      .first();
  }

  findSupplier(id: string): Promise<VoucherSupplierRow | undefined> {
    return this.knex<VoucherSupplierRow>('pur_suppliers')
      .withSchema(APP_SCHEMA)
      .select('id', 'status')
      .where({ id })
      .first();
  }

  /*
   * Gapless number per prefix and branch (rolled back with the
   * transaction). IN-HQ-000001 / OUT-BR01-000001 by default, or the
   * voucher type's own prefix when it has one set (checklist #2).
   */
  async nextNumber(
    trx: Knex.Transaction,
    type: Pick<VoucherType, 'direction' | 'number_prefix'>,
    branchId: string | null,
  ): Promise<string> {
    await this.activationGuard.assert(branchId, 'INV', null, trx);

    /* Z1_GLUE: the default in / out vouchers use the central numbering; a type with its own prefix keeps it */
    if (!type.number_prefix) {
      return this.numberingGlue.issue(
        trx,
        type.direction === 'in' ? 'inv_in' : 'inv_out',
        null,
        () => this.legacyNextNumber(trx, type, branchId),
      );
    }

    return this.legacyNextNumber(trx, type, branchId);
  }

  private async legacyNextNumber(
    trx: Knex.Transaction,
    type: Pick<VoucherType, 'direction' | 'number_prefix'>,
    branchId: string | null,
  ): Promise<string> {
    const prefix =
      type.number_prefix ?? (type.direction === 'in' ? 'IN' : 'OUT');

    const result = await trx.raw<{ rows: SequenceRow[] }>(
      `
      INSERT INTO ${APP_SCHEMA}.inv_document_sequences (doc_type, branch_key, last_no)
      VALUES (?, ?, 1)
      ON CONFLICT (doc_type, branch_key)
      DO UPDATE SET last_no = ${APP_SCHEMA}.inv_document_sequences.last_no + 1
      RETURNING last_no
      `,
      [prefix, branchId ?? 'HQ'],
    );

    let code = 'HQ';

    if (branchId) {
      const branch = await trx<BranchCodeRow>('branches')
        .withSchema(APP_SCHEMA)
        .select('id', 'code')
        .where({ id: branchId })
        .first();

      code = branch?.code ?? 'BR';
    }

    const next = Number(result.rows[0]?.last_no ?? 1);

    return `${prefix}-${code}-${String(next).padStart(6, '0')}`;
  }

  /*
   * ---------- vouchers ----------
   */

  async insertVoucher(
    trx: Knex.Transaction,
    data: Record<string, unknown>,
  ): Promise<InventoryVoucher> {
    const rows: unknown = await trx(VOUCHERS)
      .withSchema(APP_SCHEMA)
      .insert(data)
      .returning('*');

    return (rows as InventoryVoucher[])[0];
  }

  findById(id: string): Promise<InventoryVoucher | undefined> {
    return this.knex<InventoryVoucher>(VOUCHERS)
      .withSchema(APP_SCHEMA)
      .where({ id })
      .first();
  }

  lockById(
    trx: Knex.Transaction,
    id: string,
  ): Promise<InventoryVoucher | undefined> {
    return trx<InventoryVoucher>(VOUCHERS)
      .withSchema(APP_SCHEMA)
      .where({ id })
      .forUpdate()
      .first();
  }

  async updateVoucher(
    trx: Knex.Transaction,
    id: string,
    changes: Record<string, unknown>,
  ): Promise<void> {
    await trx(VOUCHERS).withSchema(APP_SCHEMA).where({ id }).update(changes);
  }

  async replaceLines(
    trx: Knex.Transaction,
    voucherId: string,
    lines: Record<string, unknown>[],
  ): Promise<void> {
    await trx(LINES)
      .withSchema(APP_SCHEMA)
      .where({ voucher_id: voucherId })
      .delete();

    if (lines.length > 0) {
      await trx(LINES).withSchema(APP_SCHEMA).insert(lines);
    }
  }

  findLines(
    trx: Knex.Transaction,
    voucherId: string,
  ): Promise<InventoryVoucherLine[]> {
    return trx<InventoryVoucherLine>(LINES)
      .withSchema(APP_SCHEMA)
      .where({ voucher_id: voucherId })
      .orderBy('line_no', 'asc');
  }

  async updateLine(
    trx: Knex.Transaction,
    id: string,
    changes: Record<string, unknown>,
  ): Promise<void> {
    await trx(LINES).withSchema(APP_SCHEMA).where({ id }).update(changes);
  }

  async findMovementIds(
    trx: Knex.Transaction,
    groupId: string,
  ): Promise<string[]> {
    const rows = await trx<MovementIdRow>('inv_stock_movements')
      .withSchema(APP_SCHEMA)
      .select('id')
      .where({ movement_group_id: groupId })
      .orderBy('id', 'desc');

    return rows.map((row) => row.id);
  }

  async findViewById(id: string): Promise<InventoryVoucherView | undefined> {
    const rows: unknown = await this.viewQuery().where('v.id', id).limit(1);

    return (rows as InventoryVoucherView[])[0];
  }

  async findMany(
    filters: VoucherListFilters,
    scope: DataScope,
  ): Promise<InventoryVoucherView[]> {
    const query = this.viewQuery();

    this.applyFilters(query, filters, scope);

    const rows: unknown = await query
      .orderBy('v.created_at', 'desc')
      .limit(filters.limit)
      .offset(filters.offset);

    return rows as InventoryVoucherView[];
  }

  async count(filters: VoucherListFilters, scope: DataScope): Promise<number> {
    const query = this.knex.from(`${APP_SCHEMA}.${VOUCHERS} as v`);

    this.applyFilters(query, filters, scope);

    const rows = await query.count<CountRow[]>('* as count');

    return Number(rows[0]?.count ?? 0);
  }

  async findLineViews(voucherId: string): Promise<InventoryVoucherLineView[]> {
    const rows: unknown = await this.knex
      .from(`${APP_SCHEMA}.${LINES} as l`)
      .join(`${APP_SCHEMA}.inv_items as i`, 'i.id', 'l.item_id')
      .leftJoin(`${APP_SCHEMA}.whs_locations as loc`, 'loc.id', 'l.location_id')
      .leftJoin(`${APP_SCHEMA}.inv_batches as b`, 'b.id', 'l.batch_id')
      .where('l.voucher_id', voucherId)
      .select(
        'l.id',
        'l.voucher_id',
        'l.line_no',
        'l.item_id',
        'l.qty',
        'l.uom_id',
        'l.location_id',
        'l.batch_id',
        'l.batch_no',
        'l.unit_cost',
        'l.notes',
        'l.movement_group_id',
        'l.total_cost',
        'i.sku as item_sku',
        'i.name as item_name',
        'loc.code as location_code',
        'b.batch_no as existing_batch_no',
      )
      .select(
        this.knex.raw("to_char(l.expiry_date, 'YYYY-MM-DD') AS expiry_date"),
      )
      .orderBy('l.line_no', 'asc');

    return rows as InventoryVoucherLineView[];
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

  private viewQuery(): Knex.QueryBuilder {
    return this.knex
      .from(`${APP_SCHEMA}.${VOUCHERS} as v`)
      .join(`${APP_SCHEMA}.${TYPES} as t`, 't.id', 'v.voucher_type_id')
      .join(`${APP_SCHEMA}.warehouses as w`, 'w.id', 'v.warehouse_id')
      .leftJoin(`${APP_SCHEMA}.pur_suppliers as s`, 's.id', 'v.supplier_id')
      .select(
        'v.*',
        't.code as voucher_type_code',
        't.name as voucher_type_name',
        't.base_effect',
        'w.code as warehouse_code',
        'w.name as warehouse_name',
        's.name as supplier_name',
        this.knex.raw(
          `(SELECT COUNT(*)::int FROM ${APP_SCHEMA}.${LINES} x WHERE x.voucher_id = v.id) AS lines_count`,
        ),
        this.knex.raw(
          `(SELECT SUM(x.total_cost)::text FROM ${APP_SCHEMA}.${LINES} x WHERE x.voucher_id = v.id) AS total_cost`,
        ),
      );
  }

  private applyFilters(
    query: Knex.QueryBuilder,
    filters: VoucherListFilters,
    scope: DataScope,
  ): void {
    applyBranchScope(query, 'v.branch_id', scope);

    if (filters.direction) {
      void query.where('v.direction', filters.direction);
    }

    if (filters.status) {
      void query.where('v.status', filters.status);
    }

    if (filters.voucher_type_id) {
      void query.where('v.voucher_type_id', filters.voucher_type_id);
    }

    if (filters.warehouse_id) {
      void query.where('v.warehouse_id', filters.warehouse_id);
    }

    if (filters.search) {
      const pattern = `%${filters.search.replace(/[\\%_]/g, '\\$&')}%`;

      void query.where((builder) => {
        void builder
          .whereRaw('v.voucher_number ILIKE ?', [pattern])
          .orWhereRaw('v.reference_no ILIKE ?', [pattern]);
      });
    }

    if (filters.date_from) {
      void query.where('v.created_at', '>=', filters.date_from);
    }

    if (filters.date_to) {
      void query.whereRaw("v.created_at < (?::date + INTERVAL '1 day')", [
        filters.date_to,
      ]);
    }
  }
}
