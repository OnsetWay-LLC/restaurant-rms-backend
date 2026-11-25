import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { isBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { loadTaxRateSnapshots } from '../../tax/tax-rate-snapshot';

import type {
  AddItemBarcodeDto,
  AddSupplierItemBarcodeDto,
  PurchaseBarcodeType,
  PurchaseLookupQueryDto,
} from './purchase-barcode.dto';

const APP = 'app';
const OPEN_ORDER_STATUSES = ['approved', 'sent', 'partially_received'];

export interface PurchaseBarcodeRow {
  id: string;
  barcode: string;
  barcode_type: string;
  item_id: string;
  uom_id: string;
  supplier_id: string | null;
  is_primary: boolean;
  created_at: Date;
}

export interface ResolvedPurchaseBarcode {
  item_id: string;
  uom_id: string;
  supplier_ids: string[];
}

export interface PurchaseScanSupplier {
  supplier_id: string;
  supplier_code: string;
  supplier_name: string;
  supplier_item_id: string | null;
  supplier_item_code: string | null;
  agreed_price: string | null;
  currency_code: string | null;
  tax_group_code: string | null;
  tax_rate_percent?: string | null;
  min_order_qty: string | null;
  lead_time_days: number | null;
  is_preferred: boolean;
  valid_from: string | null;
  valid_to: string | null;
  price_expired: boolean;
  barcode_registered: boolean;
}

export interface PurchaseScanResult {
  barcode: string;
  barcode_types: string[];
  item: {
    id: string;
    sku: string;
    name: string;
    status: string;
    requires_batch_tracking: boolean;
    base_uom_id: string;
    base_uom_code: string | null;
    moving_avg_cost: string;
  };
  unit: {
    uom_id: string;
    uom_code: string | null;
    uom_name: string | null;
    /* how many base units one scanned pack holds (pack size) */
    factor_to_base: string | null;
    is_base_unit: boolean;
  };
  suppliers: PurchaseScanSupplier[];
  /* the supplier asked for (supplier_id) or the preferred one */
  selected_supplier_id: string | null;
  tax_group_code: string | null;
  /* rate in force today for tax_group_code (percent, 4 decimals) */
  tax_rate_percent: string | null;
  tax_treatment: string | null;
  last_purchase: {
    receipt_id: string;
    grn_number: string;
    receipt_date: string;
    supplier_id: string;
    supplier_name: string;
    unit_cost: string;
    uom_code: string | null;
    tax_group_code: string | null;
  } | null;
  stock: {
    base_uom_code: string | null;
    branch_id: string | null;
    total_qty: string;
    warehouses: {
      warehouse_id: string;
      warehouse_name: string;
      branch_id: string | null;
      qty: string;
    }[];
  };
  open_order_lines: {
    order_id: string;
    po_number: string;
    status: string;
    supplier_id: string;
    supplier_name: string;
    warehouse_id: string;
    line_id: string;
    line_no: number;
    uom_code: string | null;
    qty_ordered: string;
    qty_received: string;
    qty_remaining: string;
    unit_price: string;
    expected_date: string | null;
  }[];
}

interface ItemRow {
  id: string;
  sku: string;
  name: string;
  status: string;
  requires_batch_tracking: boolean;
  base_uom_id: string;
  base_uom_code: string | null;
  moving_avg_cost: string;
}

interface SupplierItemScanRow {
  supplier_id: string;
  supplier_code: string;
  supplier_name: string;
  supplier_item_id: string;
  supplier_item_code: string | null;
  agreed_price: string | null;
  currency_code: string | null;
  tax_group_code: string | null;
  min_order_qty: string;
  lead_time_days: number | null;
  is_preferred: boolean;
  valid_from: Date | string | null;
  valid_to: Date | string | null;
}

interface LastReceiptRow {
  receipt_id: string;
  grn_number: string;
  receipt_date: Date | string;
  supplier_id: string;
  supplier_name: string;
  unit_cost: string;
  uom_code: string | null;
  tax_group_code: string | null;
}

interface StockRow {
  warehouse_id: string;
  warehouse_name: string;
  branch_id: string | null;
  qty: string;
}

interface OpenLineRow {
  order_id: string;
  po_number: string;
  status: string;
  supplier_id: string;
  supplier_name: string;
  warehouse_id: string;
  branch_id: string;
  line_id: string;
  line_no: number;
  uom_code: string | null;
  qty_ordered: string;
  qty_received: string;
  unit_price: string;
  expected_date: Date | string | null;
}

interface LineWithBarcode {
  barcode?: string;
  item_id?: string;
  uom_id?: string;
}

async function fetchRows<T>(query: Knex.QueryBuilder): Promise<T[]> {
  const rows: unknown = await query;

  return rows as T[];
}

async function fetchFirst<T>(query: Knex.QueryBuilder): Promise<T | undefined> {
  const rows = await fetchRows<T>(query.limit(1));

  return rows[0];
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: string }).code === '23505'
  );
}

/* GS1 check digit (EAN-13 / EAN-8 / UPC-A): digits already include it */
export function gs1CheckDigitValid(digits: string): boolean {
  if (!/^\d{8,18}$/.test(digits)) return false;

  const body = digits.slice(0, -1);
  const check = Number(digits.slice(-1));
  let sum = 0;

  for (let i = body.length - 1, pos = 1; i >= 0; i -= 1, pos += 1) {
    sum += Number(body[i]) * (pos % 2 === 1 ? 3 : 1);
  }

  return (10 - (sum % 10)) % 10 === check;
}

const GS1_LENGTH: Partial<Record<PurchaseBarcodeType, number>> = {
  ean13: 13,
  ean8: 8,
  upc: 12,
};

function dateOnly(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === 'string') return value.slice(0, 10);

  return null;
}

/*
 * X4 - purchasing barcodes (inventory purchase units and supplier items),
 * the purchasing scan and the barcode -> item resolution of PO / GRN lines.
 */
@Injectable()
export class PurchaseBarcodesService {
  constructor(private readonly databaseService: DatabaseService) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ add / remove --------------------- */

  async addForSupplierItem(
    supplierId: string,
    supplierItemId: string,
    dto: AddSupplierItemBarcodeDto,
    actorUserId: string,
  ): Promise<PurchaseBarcodeRow> {
    const si = await fetchFirst<{ item_id: string; uom_id: string }>(
      this.db()('pur_supplier_items')
        .withSchema(APP)
        .select('item_id', 'uom_id')
        .where({ id: supplierItemId, supplier_id: supplierId }),
    );

    if (!si) {
      throw new NotFoundException({
        code: 'SUPPLIER_ITEM_NOT_FOUND',
        message: 'Supplier item was not found.',
      });
    }

    return this.insert(dto, si.item_id, si.uom_id, supplierId, actorUserId);
  }

  async addForItem(
    itemId: string,
    dto: AddItemBarcodeDto,
    actorUserId: string,
  ): Promise<PurchaseBarcodeRow> {
    return this.insert(dto, itemId, dto.uom_id, null, actorUserId);
  }

  async listForItem(itemId: string): Promise<PurchaseBarcodeRow[]> {
    return fetchRows<PurchaseBarcodeRow>(
      this.db()('pur_item_barcodes')
        .withSchema(APP)
        .select('*')
        .where({ item_id: itemId })
        .orderBy([
          { column: 'is_primary', order: 'desc' },
          { column: 'created_at', order: 'asc' },
        ]),
    );
  }

  async listForSupplierItem(
    supplierId: string,
    supplierItemId: string,
  ): Promise<PurchaseBarcodeRow[]> {
    const si = await fetchFirst<{ item_id: string; uom_id: string }>(
      this.db()('pur_supplier_items')
        .withSchema(APP)
        .select('item_id', 'uom_id')
        .where({ id: supplierItemId, supplier_id: supplierId }),
    );

    if (!si) {
      throw new NotFoundException({
        code: 'SUPPLIER_ITEM_NOT_FOUND',
        message: 'Supplier item was not found.',
      });
    }

    return fetchRows<PurchaseBarcodeRow>(
      this.db()('pur_item_barcodes')
        .withSchema(APP)
        .select('*')
        .where({
          item_id: si.item_id,
          uom_id: si.uom_id,
          supplier_id: supplierId,
        })
        .orderBy('created_at', 'asc'),
    );
  }

  async remove(barcodeId: string): Promise<{ deleted: true }> {
    const count = await this.db()('pur_item_barcodes')
      .withSchema(APP)
      .where({ id: barcodeId })
      .delete();

    if (count === 0) {
      throw new NotFoundException({
        code: 'BARCODE_NOT_FOUND',
        message: 'Barcode was not found.',
      });
    }

    return { deleted: true };
  }

  private async insert(
    dto: AddSupplierItemBarcodeDto,
    itemId: string,
    uomId: string,
    supplierId: string | null,
    actorUserId: string,
  ): Promise<PurchaseBarcodeRow> {
    const barcode = dto.barcode.trim();
    const type: PurchaseBarcodeType = dto.barcode_type ?? 'ean13';

    this.assertChecksum(barcode, type, dto.validate_checksum === true);

    try {
      return await this.db().transaction(async (trx) => {
        await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [
          barcode.toUpperCase(),
        ]);

        const item = await fetchFirst<{ id: string }>(
          trx('inv_items').withSchema(APP).select('id').where({ id: itemId }),
        );

        if (!item) {
          throw new NotFoundException({
            code: 'ITEM_NOT_FOUND',
            message: 'Inventory item was not found.',
          });
        }

        const unit = await fetchFirst<{ id: string }>(
          trx('uom_units').withSchema(APP).select('id').where({ id: uomId }),
        );

        if (!unit) {
          throw new NotFoundException({
            code: 'UOM_NOT_FOUND',
            message: 'Unit of measure was not found.',
          });
        }

        const existing = await fetchRows<PurchaseBarcodeRow>(
          trx('pur_item_barcodes')
            .withSchema(APP)
            .select('*')
            .whereRaw('upper(barcode) = ?', [barcode.toUpperCase()]),
        );

        for (const row of existing) {
          if (row.item_id !== itemId || row.uom_id !== uomId) {
            throw new ConflictException({
              code: 'BARCODE_CONFLICT',
              message:
                'This barcode already identifies another item or unit in purchasing.',
              item_id: row.item_id,
              uom_id: row.uom_id,
            });
          }

          if (row.supplier_id === supplierId) {
            throw new ConflictException({
              code: 'DUPLICATE_BARCODE',
              message: 'This barcode is already registered here.',
            });
          }
        }

        if (dto.is_primary === true) {
          const clear = trx('pur_item_barcodes')
            .withSchema(APP)
            .where({ item_id: itemId, uom_id: uomId });

          if (supplierId) clear.andWhere({ supplier_id: supplierId });
          else clear.whereNull('supplier_id');

          await clear.update({ is_primary: false });
        }

        const [row] = await fetchRows<PurchaseBarcodeRow>(
          trx('pur_item_barcodes')
            .withSchema(APP)
            .insert({
              barcode,
              barcode_type: type,
              item_id: itemId,
              uom_id: uomId,
              supplier_id: supplierId,
              is_primary: dto.is_primary ?? false,
              created_by: actorUserId,
            })
            .returning('*'),
        );

        return row;
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException({
          code: 'DUPLICATE_BARCODE',
          message: 'This barcode is already registered.',
        });
      }
      throw error;
    }
  }

  private assertChecksum(
    barcode: string,
    type: PurchaseBarcodeType,
    enforce: boolean,
  ): void {
    if (!enforce) return;

    const length = GS1_LENGTH[type];

    if (length === undefined) return;

    if (barcode.length !== length || !gs1CheckDigitValid(barcode)) {
      throw new UnprocessableEntityException({
        code: 'INVALID_BARCODE_CHECKSUM',
        message: `Not a valid ${type.toUpperCase()} barcode (length or check digit).`,
      });
    }
  }

  /* ------------------------------ resolve for PO / GRN lines ------- */

  async resolve(barcode: string): Promise<ResolvedPurchaseBarcode | null> {
    const rows = await fetchRows<PurchaseBarcodeRow>(
      this.db()('pur_item_barcodes')
        .withSchema(APP)
        .select('*')
        .whereRaw('upper(barcode) = ?', [barcode.trim().toUpperCase()]),
    );

    if (rows.length === 0) return null;

    return {
      item_id: rows[0].item_id,
      uom_id: rows[0].uom_id,
      supplier_ids: rows
        .map((row) => row.supplier_id)
        .filter((id): id is string => id !== null),
    };
  }

  /*
   * A line may carry `barcode` instead of item_id / uom_id: the item and the
   * unit are filled in place before the normal validation runs. A line that
   * names its item and unit itself keeps them (a different item than the
   * barcode's is refused).
   */
  async resolveLines(lines: LineWithBarcode[]): Promise<void> {
    for (const line of lines) {
      const code = line.barcode?.trim();

      if (!code) continue;

      const found = await this.resolve(code);

      if (!found) {
        throw new NotFoundException({
          code: 'BARCODE_NOT_FOUND',
          message: `No purchasing item has the barcode ${code}.`,
          barcode: code,
        });
      }

      if (line.item_id && line.item_id !== found.item_id) {
        throw new UnprocessableEntityException({
          code: 'BARCODE_ITEM_MISMATCH',
          message: 'The barcode belongs to a different item than item_id.',
          barcode: code,
        });
      }

      line.item_id = found.item_id;
      line.uom_id = line.uom_id ?? found.uom_id;
    }
  }

  /* ------------------------------ scan ----------------------------- */

  async lookup(
    query: PurchaseLookupQueryDto,
    scope: DataScope,
  ): Promise<PurchaseScanResult> {
    const barcode = query.barcode.trim();
    const rows = await fetchRows<PurchaseBarcodeRow>(
      this.db()('pur_item_barcodes')
        .withSchema(APP)
        .select('*')
        .whereRaw('upper(barcode) = ?', [barcode.toUpperCase()]),
    );

    if (rows.length === 0) {
      throw new NotFoundException({
        code: 'BARCODE_NOT_FOUND',
        message: 'No purchasing item has this barcode.',
        barcode,
      });
    }

    const itemId = rows[0].item_id;
    const uomId = rows[0].uom_id;
    const knex = this.db();

    const item = await fetchFirst<ItemRow>(
      knex('inv_items as i')
        .withSchema(APP)
        .leftJoin('uom_units as bu', 'bu.id', 'i.base_uom_id')
        .select(
          'i.id',
          'i.sku',
          'i.name',
          'i.status',
          'i.requires_batch_tracking',
          'i.base_uom_id',
          'bu.code as base_uom_code',
          knex.raw('i.moving_avg_cost::numeric(18,4)::text as moving_avg_cost'),
        )
        .where('i.id', itemId),
    );

    if (!item) {
      throw new NotFoundException({
        code: 'ITEM_NOT_FOUND',
        message: 'Inventory item was not found.',
      });
    }

    const unitRow = await fetchFirst<{
      code: string | null;
      name: string | null;
    }>(
      knex('uom_units as u')
        .withSchema(APP)
        .select('u.code', 'u.name')
        .where('u.id', uomId),
    );
    const factorRow = await fetchFirst<{ factor: string }>(
      knex('uom_item_units')
        .withSchema(APP)
        .select(knex.raw('factor_to_base::numeric(18,6)::text as factor'))
        .where({ item_id: itemId, unit_id: uomId })
        .whereNull('effective_to')
        .orderBy('effective_from', 'desc'),
    );
    const isBase = uomId === item.base_uom_id;

    const suppliers = await this.suppliersFor(
      itemId,
      uomId,
      rows.map((row) => row.supplier_id).filter((id): id is string => !!id),
    );
    const selected =
      (query.supplier_id &&
        suppliers.find((row) => row.supplier_id === query.supplier_id)
          ?.supplier_id) ||
      suppliers.find((row) => row.is_preferred)?.supplier_id ||
      null;
    const selectedRow = suppliers.find((row) => row.supplier_id === selected);
    const lastPurchase = await this.lastPurchase(
      itemId,
      uomId,
      query.supplier_id,
    );
    const scanTaxCode =
      selectedRow?.tax_group_code ?? lastPurchase?.tax_group_code ?? null;
    const taxSnapshots = await loadTaxRateSnapshots(
      this.db(),
      [scanTaxCode, ...suppliers.map((row) => row.tax_group_code)],
      query.branch_id ?? null,
    );
    const scanTax = scanTaxCode ? taxSnapshots.get(scanTaxCode) : undefined;

    for (const row of suppliers) {
      row.tax_rate_percent =
        (row.tax_group_code &&
          taxSnapshots.get(row.tax_group_code)?.rate_percent) ||
        null;
    }

    return {
      barcode,
      barcode_types: [...new Set(rows.map((row) => row.barcode_type))],
      item: {
        id: item.id,
        sku: item.sku,
        name: item.name,
        status: item.status,
        requires_batch_tracking: item.requires_batch_tracking,
        base_uom_id: item.base_uom_id,
        base_uom_code: item.base_uom_code,
        moving_avg_cost: item.moving_avg_cost,
      },
      unit: {
        uom_id: uomId,
        uom_code: unitRow?.code ?? null,
        uom_name: unitRow?.name ?? null,
        factor_to_base: isBase ? '1.000000' : (factorRow?.factor ?? null),
        is_base_unit: isBase,
      },
      suppliers,
      selected_supplier_id: selected,
      tax_group_code: scanTaxCode,
      tax_rate_percent: scanTax?.rate_percent ?? null,
      tax_treatment: scanTax?.tax_treatment ?? null,
      last_purchase: lastPurchase,
      stock: await this.stock(
        itemId,
        item.base_uom_code,
        query.branch_id ?? null,
        scope,
      ),
      open_order_lines: await this.openLines(
        itemId,
        uomId,
        query.supplier_id ?? null,
        query.branch_id ?? null,
        scope,
      ),
    };
  }

  private async suppliersFor(
    itemId: string,
    uomId: string,
    barcodeSupplierIds: string[],
  ): Promise<PurchaseScanSupplier[]> {
    const today = new Date().toISOString().slice(0, 10);
    const sis = await fetchRows<SupplierItemScanRow>(
      this.db()('pur_supplier_items as si')
        .withSchema(APP)
        .join('pur_suppliers as s', 's.id', 'si.supplier_id')
        .select(
          'si.supplier_id',
          's.code as supplier_code',
          's.name as supplier_name',
          'si.id as supplier_item_id',
          'si.supplier_item_code',
          'si.agreed_price',
          'si.currency_code',
          'si.tax_group_code',
          'si.min_order_qty',
          'si.lead_time_days',
          'si.is_preferred',
          'si.valid_from',
          'si.valid_to',
        )
        .where({
          'si.item_id': itemId,
          'si.uom_id': uomId,
          'si.is_active': true,
        })
        .orderBy([
          { column: 'si.is_preferred', order: 'desc' },
          { column: 'si.agreed_price', order: 'asc' },
        ]),
    );

    const result: PurchaseScanSupplier[] = sis.map((row) => {
      const validTo = dateOnly(row.valid_to);

      return {
        supplier_id: row.supplier_id,
        supplier_code: row.supplier_code,
        supplier_name: row.supplier_name,
        supplier_item_id: row.supplier_item_id,
        supplier_item_code: row.supplier_item_code,
        agreed_price:
          row.agreed_price === null
            ? null
            : new Decimal(row.agreed_price).toFixed(4),
        currency_code: row.currency_code,
        tax_group_code: row.tax_group_code,
        min_order_qty: new Decimal(row.min_order_qty).toFixed(4),
        lead_time_days: row.lead_time_days,
        is_preferred: row.is_preferred,
        valid_from: dateOnly(row.valid_from),
        valid_to: validTo,
        price_expired: validTo !== null && validTo < today,
        barcode_registered: barcodeSupplierIds.includes(row.supplier_id),
      };
    });

    /* a supplier that has the barcode but no agreed-price row yet */
    const missing = barcodeSupplierIds.filter(
      (id) => !result.some((row) => row.supplier_id === id),
    );

    if (missing.length > 0) {
      const extra = await fetchRows<{ id: string; code: string; name: string }>(
        this.db()('pur_suppliers')
          .withSchema(APP)
          .select('id', 'code', 'name')
          .whereIn('id', missing),
      );

      for (const s of extra) {
        result.push({
          supplier_id: s.id,
          supplier_code: s.code,
          supplier_name: s.name,
          supplier_item_id: null,
          supplier_item_code: null,
          agreed_price: null,
          currency_code: null,
          tax_group_code: null,
          min_order_qty: null,
          lead_time_days: null,
          is_preferred: false,
          valid_from: null,
          valid_to: null,
          price_expired: false,
          barcode_registered: true,
        });
      }
    }

    return result;
  }

  private async lastPurchase(
    itemId: string,
    uomId: string,
    supplierId?: string,
  ): Promise<PurchaseScanResult['last_purchase']> {
    const query = this.db()('pur_goods_receipt_lines as l')
      .withSchema(APP)
      .join('pur_goods_receipts as r', 'r.id', 'l.receipt_id')
      .join('pur_suppliers as s', 's.id', 'r.supplier_id')
      .leftJoin('uom_units as u', 'u.id', 'l.uom_id')
      .select(
        'r.id as receipt_id',
        'r.grn_number',
        'r.receipt_date',
        'r.supplier_id',
        's.name as supplier_name',
        'l.unit_cost',
        'u.code as uom_code',
        'l.tax_group_code',
      )
      .where({ 'l.item_id': itemId, 'l.uom_id': uomId, 'r.status': 'posted' })
      .orderBy([
        { column: 'r.receipt_date', order: 'desc' },
        { column: 'r.posted_at', order: 'desc' },
      ]);

    if (supplierId) query.andWhere('r.supplier_id', supplierId);

    const row = await fetchFirst<LastReceiptRow>(query);

    if (!row) return null;

    return {
      receipt_id: row.receipt_id,
      grn_number: row.grn_number,
      receipt_date: dateOnly(row.receipt_date) ?? '',
      supplier_id: row.supplier_id,
      supplier_name: row.supplier_name,
      unit_cost: new Decimal(row.unit_cost).toFixed(4),
      uom_code: row.uom_code,
      tax_group_code: row.tax_group_code,
    };
  }

  private async stock(
    itemId: string,
    baseUomCode: string | null,
    branchId: string | null,
    scope: DataScope,
  ): Promise<PurchaseScanResult['stock']> {
    const query = this.db()('inv_stock_movements as m')
      .withSchema(APP)
      .join('warehouses as w', 'w.id', 'm.warehouse_id')
      .select(
        'w.id as warehouse_id',
        'w.name as warehouse_name',
        'w.branch_id',
        this.db().raw('SUM(m.qty_signed)::numeric(18,4)::text as qty'),
      )
      .where('m.item_id', itemId)
      .groupBy('w.id', 'w.name', 'w.branch_id')
      .orderBy('w.name', 'asc');

    if (branchId) query.andWhere('w.branch_id', branchId);

    const rows = (await fetchRows<StockRow>(query)).filter((row) =>
      isBranchInScope(scope, row.branch_id),
    );
    const total = rows.reduce((sum, row) => sum.plus(row.qty), new Decimal(0));

    return {
      base_uom_code: baseUomCode,
      branch_id: branchId,
      total_qty: total.toFixed(4),
      warehouses: rows,
    };
  }

  private async openLines(
    itemId: string,
    uomId: string,
    supplierId: string | null,
    branchId: string | null,
    scope: DataScope,
  ): Promise<PurchaseScanResult['open_order_lines']> {
    const query = this.db()('pur_purchase_order_lines as l')
      .withSchema(APP)
      .join('pur_purchase_orders as o', 'o.id', 'l.order_id')
      .join('pur_suppliers as s', 's.id', 'o.supplier_id')
      .leftJoin('uom_units as u', 'u.id', 'l.uom_id')
      .select(
        'o.id as order_id',
        'o.po_number',
        'o.status',
        'o.supplier_id',
        's.name as supplier_name',
        'o.warehouse_id',
        'o.branch_id',
        'l.id as line_id',
        'l.line_no',
        'u.code as uom_code',
        'l.qty_ordered',
        'l.qty_received',
        'l.unit_price',
        'o.expected_date',
      )
      .where({ 'l.item_id': itemId, 'l.uom_id': uomId })
      .whereIn('o.status', OPEN_ORDER_STATUSES)
      .whereRaw('l.qty_ordered > l.qty_received')
      .orderBy([
        { column: 'o.expected_date', order: 'asc' },
        { column: 'o.po_number', order: 'asc' },
      ])
      .limit(50);

    if (supplierId) query.andWhere('o.supplier_id', supplierId);
    if (branchId) query.andWhere('o.branch_id', branchId);

    return (await fetchRows<OpenLineRow>(query))
      .filter((row) => isBranchInScope(scope, row.branch_id))
      .map((row) => ({
        order_id: row.order_id,
        po_number: row.po_number,
        status: row.status,
        supplier_id: row.supplier_id,
        supplier_name: row.supplier_name,
        warehouse_id: row.warehouse_id,
        line_id: row.line_id,
        line_no: row.line_no,
        uom_code: row.uom_code,
        qty_ordered: new Decimal(row.qty_ordered).toFixed(4),
        qty_received: new Decimal(row.qty_received).toFixed(4),
        qty_remaining: new Decimal(row.qty_ordered)
          .minus(row.qty_received)
          .toFixed(4),
        unit_price: new Decimal(row.unit_price).toFixed(4),
        expected_date: dateOnly(row.expected_date),
      }));
  }
}
