import {
  ConflictException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthorizationAssignment } from '../../../auth/authorization/authorization.types';
import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';

import { BooksService } from '../../accounting/books/books.service';
import type { CreateStockMovementDto } from '../../inventory/stock-movements/dto/create-stock-movement.dto';
import { StockMovementsService } from '../../inventory/stock-movements/stock-movements.service';
import { SclReadingsService } from '../../payments/scales/scl-readings.service';
import { QualityAlertsService } from '../../quality/alerts/quality-alerts.service';
import { SupplyLinksPolicyService } from '../../inventory/warehouse-supply-links/supply-links-policy.service';
import { PurchaseEventsService } from '../common/document-events.service';
import { PurchaseNumbersService } from '../common/document-numbers.service';
import { PurchaseOrderStatusService } from '../common/order-status.service';
import { PurchaseSettingsService } from '../common/purchase-settings.service';
import { PurchaseTaxService } from '../common/purchase-tax.service';
import { PUR_GRN_SOURCE_TYPE } from '../common/purchasing.constants';
import { ReturnSuggestionsService } from '../return-suggestions/return-suggestions.service';

import type { InspectReceiptDto } from './dto/receipt-qc.dto';
import type { CreateGoodsReceiptDto } from './dto/create-goods-receipt.dto';
import type { GoodsReceiptLineDto } from './dto/goods-receipt-line.dto';
import type { ListGoodsReceiptsQueryDto } from './dto/list-goods-receipts-query.dto';
import type { ReceiptFromOrderDto } from './dto/receipt-from-order.dto';
import type { UpdateGoodsReceiptDto } from './dto/update-goods-receipt.dto';
import { GoodsReceiptsRepository } from './goods-receipts.repository';
import type {
  GoodsReceiptDetail,
  GoodsReceiptRow,
  PaginatedReceipts,
  PreparedReceiptLine,
  ReceiptOrderLineRow,
  ReceiptOrderRow,
  ReceiptStatus,
  ReceiptSupplierRow,
  ReceiptWarehouseRow,
} from './goods-receipts.types';

const RECEIVABLE_ORDER_STATUSES = [
  'approved',
  'sent',
  'partially_received',
  'received',
];

function dateOnly(value: unknown): string {
  return value instanceof Date
    ? value.toISOString().slice(0, 10)
    : String(value).slice(0, 10);
}

/*
 * Pure: the QC outcome of a receipt from its line quantities.
 */
export function qcStatusOf(
  lines: { accepted: string | number; rejected: string | number }[],
): 'passed' | 'partial' | 'rejected' {
  const accepted = lines.reduce(
    (sum, line) => sum.plus(line.accepted),
    new Decimal(0),
  );
  const rejected = lines.reduce(
    (sum, line) => sum.plus(line.rejected),
    new Decimal(0),
  );

  if (rejected.isZero()) return 'passed';

  return accepted.isZero() ? 'rejected' : 'partial';
}

/*
 * PUR — goods receipts (GRN). draft → posted → reversed · draft →
 * cancelled. Posting = one `receive` stock movement per accepted line
 * (supplier, batch, expiry, shelf, cost = the order price WITHOUT tax)
 * and its journal entry (Dr stock / Cr supplier account), all in one
 * transaction. The order lines' received quantity follows.
 */
@Injectable()
export class GoodsReceiptsService {
  constructor(
    private readonly repository: GoodsReceiptsRepository,
    private readonly stockMovements: StockMovementsService,
    private readonly supplyLinks: SupplyLinksPolicyService,
    private readonly settings: PurchaseSettingsService,
    private readonly numbers: PurchaseNumbersService,
    private readonly events: PurchaseEventsService,
    private readonly orderStatus: PurchaseOrderStatusService,
    private readonly tax: PurchaseTaxService,
    private readonly books: BooksService,
    private readonly returnSuggestions: ReturnSuggestionsService,
    private readonly weighing: SclReadingsService,
    @Optional() private readonly qualityAlerts?: QualityAlertsService,
  ) {}

  private readonly logger = new Logger(GoodsReceiptsService.name);

  /* QLT FR-QLT-001: an item with more than 20% rejected raises an alert (never blocks posting) */
  private async alertHighRejection(
    trx: Knex.Transaction,
    receipt: { id: string; grn_number: string; branch_id: string },
    lines: { item_id: string; qty_received: string; qty_rejected: string }[],
    actorUserId: string,
  ): Promise<void> {
    if (!this.qualityAlerts) return;

    const totals = new Map<string, { accepted: Decimal; rejected: Decimal }>();

    for (const line of lines) {
      const entry = totals.get(line.item_id) ?? {
        accepted: new Decimal(0),
        rejected: new Decimal(0),
      };

      entry.accepted = entry.accepted.plus(line.qty_received);
      entry.rejected = entry.rejected.plus(line.qty_rejected);
      totals.set(line.item_id, entry);
    }

    let high = false;

    for (const entry of totals.values()) {
      const delivered = entry.accepted.plus(entry.rejected);

      if (delivered.gt(0) && entry.rejected.div(delivered).gt('0.2'))
        high = true;
    }

    if (!high) return;

    try {
      await trx.transaction(async (savepoint) => {
        await this.qualityAlerts?.raise(savepoint, {
          eventType: 'receiving_reject_high',
          branchId: receipt.branch_id,
          title: `High rejection on receipt ${receipt.grn_number}`,
          message:
            'More than 20% of at least one item was rejected on receiving.',
          entityType: 'pur_goods_receipt',
          entityId: receipt.id,
          dedupeKey: `receiving_reject_high:${receipt.id}`,
          actorUserId,
        });
      });
    } catch (error) {
      this.logger.warn(
        `Quality alert for receipt ${receipt.id} failed: ${String(error)}`,
      );
    }
  }

  /* ------------------------------ reads ----------------------------- */

  async list(
    query: ListGoodsReceiptsQueryDto,
    scope: DataScope,
  ): Promise<PaginatedReceipts> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 25;
    const { rows, total } = await this.repository.list({
      status: query.status,
      supplier_id: query.supplier_id,
      order_id: query.order_id,
      warehouse_id: query.warehouse_id,
      from: query.from,
      to: query.to,
      search: query.search,
      limit,
      offset: (page - 1) * limit,
    });

    return {
      items: rows.filter((row) => this.inScope(scope, row.branch_id)),
      total,
      page,
      limit,
    };
  }

  async get(id: string, scope: DataScope): Promise<GoodsReceiptDetail> {
    const detail = await this.getDetail(id);

    assertBranchInScope(scope, detail.branch_id);

    return detail;
  }

  /* ------------------------------ create ---------------------------- */

  async create(
    dto: CreateGoodsReceiptDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<GoodsReceiptDetail> {
    const settings = await this.settings.get();
    let order: ReceiptOrderRow | undefined;
    let supplierId = dto.supplier_id;

    if (dto.order_id) {
      order = await this.requireReceivableOrder(dto.order_id);

      if (dto.supplier_id && dto.supplier_id !== order.supplier_id) {
        throw new UnprocessableEntityException({
          code: 'SUPPLIER_MISMATCH',
          message: 'The supplier differs from the order supplier.',
        });
      }

      supplierId = order.supplier_id;
    } else if (settings.require_po) {
      throw this.poRequired();
    }

    if (!supplierId) {
      throw new UnprocessableEntityException({
        code: 'SUPPLIER_REQUIRED',
        message: 'supplier_id is required for a receipt without an order.',
      });
    }

    const warehouseId = dto.warehouse_id ?? order?.warehouse_id;

    if (!warehouseId) {
      throw new UnprocessableEntityException({
        code: 'WAREHOUSE_REQUIRED',
        message: 'warehouse_id is required.',
      });
    }

    const supplier = await this.requireSupplier(supplierId);
    const warehouse = await this.requireWarehouse(warehouseId, scope);
    const branchId = warehouse.branch_id ?? (await this.books.motherBranchId());

    await this.supplyLinks.assertSupplierLink(supplier.id, warehouse.id);

    const lines = await this.prepareLines(
      dto.lines,
      order,
      warehouse,
      branchId,
      dto.receipt_date,
    );

    const id = await this.repository.transaction(async (trx) => {
      const number = await this.numbers.next(trx, 'receipt', branchId);
      const receipt = await this.repository.insert(trx, {
        grn_number: number,
        order_id: order?.id ?? null,
        supplier_id: supplier.id,
        branch_id: branchId,
        warehouse_id: warehouse.id,
        status: 'draft',
        qc_status: settings.qc_required ? 'pending' : 'not_required',
        receipt_date: dto.receipt_date,
        delivery_note_no: dto.delivery_note_no?.trim() || null,
        notes: dto.notes?.trim() || null,
        created_by: actorUserId,
      });

      await this.repository.replaceLines(trx, receipt.id, lines);
      await this.applyWeighing(
        trx,
        receipt.id,
        branchId,
        actorUserId,
        dto.lines,
        lines,
      );
      await this.events.log(trx, {
        type: 'receipt',
        id: receipt.id,
        event: 'created',
        to: 'draft',
        actorUserId,
      });

      return receipt.id;
    });

    return this.getDetail(id);
  }

  async createFromOrder(
    orderId: string,
    dto: ReceiptFromOrderDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<GoodsReceiptDetail> {
    await this.requireReceivableOrder(orderId);
    const orderLines = await this.repository.openOrderLines(orderId);
    const open = orderLines.filter((line) =>
      new Decimal(line.qty_ordered).gt(line.qty_received),
    );

    if (open.length === 0) {
      throw new UnprocessableEntityException({
        code: 'ORDER_FULLY_RECEIVED',
        message: 'Every quantity of this order was already received.',
      });
    }

    return this.create(
      {
        order_id: orderId,
        warehouse_id: dto.warehouse_id,
        receipt_date: dto.receipt_date ?? new Date().toISOString().slice(0, 10),
        delivery_note_no: dto.delivery_note_no,
        notes: dto.notes,
        lines: open.map((line) => ({
          order_line_id: line.id,
          qty_received: new Decimal(line.qty_ordered)
            .minus(line.qty_received)
            .toNumber(),
        })),
      },
      actorUserId,
      scope,
    );
  }

  /* ------------------------------ update ---------------------------- */

  async update(
    id: string,
    dto: UpdateGoodsReceiptDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<GoodsReceiptDetail> {
    const current = await this.requireScoped(id, scope);

    await this.repository.transaction(async (trx) => {
      const receipt = await this.lockInStatus(trx, id, ['draft']);
      const data: Record<string, unknown> = {
        updated_at: new Date(),
        updated_by: actorUserId,
      };
      let warehouse: ReceiptWarehouseRow | undefined;
      let branchId = receipt.branch_id;

      if (dto.warehouse_id && dto.warehouse_id !== receipt.warehouse_id) {
        warehouse = await this.requireWarehouse(dto.warehouse_id, scope);
        branchId = warehouse.branch_id ?? (await this.books.motherBranchId());
        data.warehouse_id = warehouse.id;
        data.branch_id = branchId;
      }

      if (dto.receipt_date) data.receipt_date = dto.receipt_date;
      if (dto.delivery_note_no !== undefined) {
        data.delivery_note_no = dto.delivery_note_no.trim() || null;
      }
      if (dto.notes !== undefined) data.notes = dto.notes.trim() || null;

      if (dto.lines) {
        /* a changed receipt must be inspected / approved again */
        data.over_receipt_approved_by = null;
        data.over_receipt_approved_at = null;
        data.over_receipt_reason = null;
        if (receipt.qc_status !== 'not_required') data.qc_status = 'pending';
        data.inspected_by = null;
        data.inspected_at = null;

        const target =
          warehouse ??
          (await this.requireWarehouse(
            (data.warehouse_id as string | undefined) ?? receipt.warehouse_id,
            scope,
          ));
        const order = current.order_id
          ? await this.repository.findOrder(current.order_id, trx)
          : undefined;
        const lines = await this.prepareLines(
          dto.lines,
          order,
          target,
          branchId,
          dto.receipt_date ?? dateOnly(receipt.receipt_date),
        );

        await this.repository.replaceLines(trx, id, lines);
        await this.applyWeighing(
          trx,
          id,
          branchId,
          actorUserId,
          dto.lines,
          lines,
        );
      }

      if (warehouse) {
        await this.supplyLinks.assertSupplierLink(
          receipt.supplier_id,
          warehouse.id,
          trx,
        );
      }

      await this.repository.update(trx, id, data);
      await this.events.log(trx, {
        type: 'receipt',
        id,
        event: 'updated',
        actorUserId,
      });
    });

    return this.getDetail(id);
  }

  /* ------------------------------ post ------------------------------ */

  async post(
    id: string,
    actorUserId: string,
    scope: DataScope,
    assignments: AuthorizationAssignment[],
  ): Promise<GoodsReceiptDetail> {
    await this.requireScoped(id, scope);

    const settings = await this.settings.get();

    await this.repository.transaction(async (trx) => {
      const receipt = await this.lockInStatus(trx, id, ['draft']);
      const lines = await this.repository.findLines(id, trx);

      if (lines.length === 0) {
        throw new UnprocessableEntityException({
          code: 'RECEIPT_HAS_NO_LINES',
          message: 'Add at least one line before posting.',
        });
      }

      if (receipt.qc_status === 'pending') {
        throw new UnprocessableEntityException({
          code: 'QC_REQUIRED',
          message: 'The receipt must be inspected before it can be posted.',
        });
      }

      const supplier = await this.requireSupplier(receipt.supplier_id, trx);

      await this.supplyLinks.assertSupplierLink(
        supplier.id,
        receipt.warehouse_id,
        trx,
      );

      let order: ReceiptOrderRow | undefined;
      const orderLines = new Map<string, ReceiptOrderLineRow>();

      if (receipt.order_id) {
        order = await this.repository.lockOrder(trx, receipt.order_id);

        if (!order || !RECEIVABLE_ORDER_STATUSES.includes(order.status)) {
          throw this.orderNotReceivable(order?.status);
        }

        for (const line of await this.repository.findOrderLines(
          order.id,
          trx,
          true,
        )) {
          orderLines.set(line.id, line);
        }

        /*
         * Over-receipt: everything this receipt adds to one order line.
         */
        const added = new Map<string, Decimal>();

        for (const line of lines) {
          if (!line.order_line_id) continue;
          added.set(
            line.order_line_id,
            (added.get(line.order_line_id) ?? new Decimal(0)).plus(
              line.qty_received,
            ),
          );
        }

        for (const [lineId, qty] of added) {
          const orderLine = orderLines.get(lineId);

          if (!orderLine) {
            throw new UnprocessableEntityException({
              code: 'ORDER_LINE_NOT_FOUND',
              message:
                'A receipt line points to a line that is not on the order.',
              order_line_id: lineId,
            });
          }

          const limit = new Decimal(orderLine.qty_ordered).times(
            new Decimal(100).plus(settings.over_receipt_pct).dividedBy(100),
          );
          const total = new Decimal(orderLine.qty_received).plus(qty);

          if (total.gt(limit)) {
            /* FR-PUR-008 — an exceptional approval releases the excess */
            if (receipt.over_receipt_approved_at) continue;

            if (settings.over_receipt_requires_approval) {
              throw new UnprocessableEntityException({
                code: 'OVER_RECEIPT_APPROVAL_REQUIRED',
                message:
                  'The received quantity exceeds the ordered quantity. A manager must approve the over-receipt.',
                order_line_no: orderLine.line_no,
                qty_ordered: orderLine.qty_ordered,
                qty_already_received: orderLine.qty_received,
                qty_in_this_receipt: qty.toFixed(4),
                over_receipt_pct: settings.over_receipt_pct,
              });
            }

            throw new UnprocessableEntityException({
              code: 'OVER_RECEIPT',
              message: 'The received quantity exceeds the ordered quantity.',
              order_line_no: orderLine.line_no,
              qty_ordered: orderLine.qty_ordered,
              qty_already_received: orderLine.qty_received,
              qty_in_this_receipt: qty.toFixed(4),
              over_receipt_pct: settings.over_receipt_pct,
            });
          }
        }
      } else if (settings.require_po) {
        throw this.poRequired();
      }

      for (const line of lines) {
        const accepted = new Decimal(line.qty_received);

        if (accepted.isZero()) continue;

        const movementDto: CreateStockMovementDto = {
          item_id: line.item_id,
          warehouse_id: receipt.warehouse_id,
          movement_type: 'receive',
          qty: accepted.toNumber(),
          uom_id: line.uom_id,
          unit_cost: Number(line.unit_cost),
          supplier_id: receipt.supplier_id,
          batch_no: line.batch_no ?? undefined,
          expiry_date: line.expiry_date
            ? dateOnly(line.expiry_date)
            : undefined,
          location_id: line.location_id ?? undefined,
          reason:
            `${receipt.grn_number}${receipt.delivery_note_no ? ` — ${receipt.delivery_note_no}` : ''}`.slice(
              0,
              500,
            ),
          source_type: PUR_GRN_SOURCE_TYPE,
          source_ref_id: line.id,
        };

        let rows;

        try {
          rows = await this.stockMovements.postDocumentMovement(
            trx,
            movementDto,
            actorUserId,
            scope,
            assignments,
          );
        } catch (error) {
          throw this.withLineNo(error, line.line_no);
        }

        const totalCost = rows
          .reduce((sum, row) => sum.plus(row.total_cost ?? 0), new Decimal(0))
          .abs();

        await this.repository.updateLine(trx, line.id, {
          movement_group_id: rows[0]?.movement_group_id ?? null,
          total_cost: totalCost.toFixed(4),
        });

        if (line.order_line_id) {
          await this.repository.addOrderLineReceived(
            trx,
            line.order_line_id,
            accepted.toFixed(4),
          );
        }
      }

      await this.repository.update(trx, id, {
        status: 'posted',
        posted_at: new Date(),
        posted_by: actorUserId,
      });

      if (order) {
        await this.orderStatus.recompute(trx, order.id, actorUserId);
      }

      /* FR-PUR-009 — the rejected quantities open a return suggestion */
      await this.returnSuggestions.createWithin(
        trx,
        {
          id,
          supplier_id: receipt.supplier_id,
          branch_id: receipt.branch_id,
        },
        lines,
        actorUserId,
      );

      await this.alertHighRejection(trx, receipt, lines, actorUserId);

      await this.events.log(trx, {
        type: 'receipt',
        id,
        event: 'posted',
        from: 'draft',
        to: 'posted',
        actorUserId,
      });
    });

    return this.getDetail(id);
  }

  /* ------------------------------ QC (FR-PUR-009) ------------------- */

  async inspect(
    id: string,
    dto: InspectReceiptDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<GoodsReceiptDetail> {
    await this.requireScoped(id, scope);

    await this.repository.transaction(async (trx) => {
      const receipt = await this.lockInStatus(trx, id, ['draft']);
      const lines = await this.repository.findLines(id, trx);
      const byId = new Map(lines.map((line) => [line.id, line]));

      for (const change of dto.lines ?? []) {
        const line = byId.get(change.line_id);

        if (!line) {
          throw new UnprocessableEntityException({
            code: 'RECEIPT_LINE_NOT_FOUND',
            message: 'The line is not on this receipt.',
            line_id: change.line_id,
          });
        }

        const before = new Decimal(line.qty_received).plus(line.qty_rejected);
        const after = new Decimal(change.qty_received).plus(
          change.qty_rejected,
        );

        if (!before.equals(after)) {
          throw new UnprocessableEntityException({
            code: 'QC_TOTAL_CHANGED',
            message:
              'The inspector can move quantity between accepted and rejected but cannot change the delivered total.',
            line_no: line.line_no,
            delivered: before.toFixed(4),
          });
        }

        const rejected = new Decimal(change.qty_rejected);
        const code = change.reject_reason_code?.trim().toLowerCase() || null;

        if (rejected.gt(0)) {
          if (!code) {
            throw new UnprocessableEntityException({
              code: 'REJECT_REASON_REQUIRED',
              message: 'A rejected quantity needs a reject reason code.',
              line_no: line.line_no,
            });
          }

          if (!(await this.repository.rejectReasonExists(code))) {
            throw new UnprocessableEntityException({
              code: 'REJECT_REASON_INVALID',
              message: `Reject reason ${code} does not exist.`,
              line_no: line.line_no,
            });
          }
        }

        line.qty_received = new Decimal(change.qty_received).toFixed(4);
        line.qty_rejected = rejected.toFixed(4);
        await this.repository.updateLine(trx, line.id, {
          qty_received: line.qty_received,
          qty_rejected: line.qty_rejected,
          reject_reason_code: rejected.gt(0) ? code : null,
          reject_reason: rejected.gt(0)
            ? (change.reject_reason?.trim() ?? line.reject_reason)
            : null,
        });
      }

      const status = qcStatusOf(
        lines.map((line) => ({
          accepted: line.qty_received,
          rejected: line.qty_rejected,
        })),
      );

      /* the accepted quantity may have moved: any earlier over-receipt approval is void */
      await this.repository.update(trx, id, {
        qc_status: status,
        inspected_by: actorUserId,
        inspected_at: new Date(),
        qc_notes: dto.notes?.trim() || null,
        over_receipt_approved_by: dto.lines?.length
          ? null
          : receipt.over_receipt_approved_by,
        over_receipt_approved_at: dto.lines?.length
          ? null
          : receipt.over_receipt_approved_at,
      });
      await this.events.log(trx, {
        type: 'receipt',
        id,
        event: 'inspected',
        to: status,
        note: dto.notes ?? null,
        actorUserId,
      });
    });

    return this.getDetail(id);
  }

  listRejectReasons() {
    return this.repository.listRejectReasons();
  }

  /* ------------------------------ over-receipt (FR-PUR-008) --------- */

  async approveOverReceipt(
    id: string,
    reason: string,
    actorUserId: string,
    scope: DataScope,
  ): Promise<GoodsReceiptDetail> {
    await this.requireScoped(id, scope);

    await this.repository.transaction(async (trx) => {
      const receipt = await this.lockInStatus(trx, id, ['draft']);

      if (!receipt.order_id) {
        throw new UnprocessableEntityException({
          code: 'NOT_AN_ORDER_RECEIPT',
          message: 'Over-receipt only applies to a receipt against an order.',
        });
      }

      await this.repository.update(trx, id, {
        over_receipt_approved_by: actorUserId,
        over_receipt_approved_at: new Date(),
        over_receipt_reason: reason.trim(),
      });
      await this.events.log(trx, {
        type: 'receipt',
        id,
        event: 'over_receipt_approved',
        note: reason,
        actorUserId,
      });
    });

    return this.getDetail(id);
  }

  /* ------------------------------ cancel / reverse ------------------ */

  async cancel(
    id: string,
    reason: string,
    actorUserId: string,
    scope: DataScope,
  ): Promise<GoodsReceiptDetail> {
    await this.requireScoped(id, scope);

    await this.repository.transaction(async (trx) => {
      await this.lockInStatus(trx, id, ['draft']);
      await this.repository.update(trx, id, {
        status: 'cancelled',
        cancelled_at: new Date(),
        cancelled_by: actorUserId,
        cancel_reason: reason.trim(),
      });
      await this.events.log(trx, {
        type: 'receipt',
        id,
        event: 'cancelled',
        from: 'draft',
        to: 'cancelled',
        note: reason,
        actorUserId,
      });
    });

    return this.getDetail(id);
  }

  async reverse(
    id: string,
    reason: string,
    actorUserId: string,
    scope: DataScope,
  ): Promise<GoodsReceiptDetail> {
    await this.requireScoped(id, scope);

    await this.repository.transaction(async (trx) => {
      const receipt = await this.lockInStatus(trx, id, ['posted']);
      const lines = await this.repository.findLines(id, trx);

      for (const line of lines) {
        if (new Decimal(line.qty_returned).gt(0)) {
          throw new ConflictException({
            code: 'RECEIPT_LINE_RETURNED',
            message: 'A line of this receipt was returned to the supplier.',
            line_no: line.line_no,
          });
        }

        if (new Decimal(line.qty_invoiced).gt(0)) {
          throw new ConflictException({
            code: 'RECEIPT_LINE_INVOICED',
            message: 'A line of this receipt is on a supplier invoice.',
            line_no: line.line_no,
          });
        }
      }

      if (receipt.order_id) {
        await this.repository.lockOrder(trx, receipt.order_id);
      }

      for (const line of lines) {
        if (line.movement_group_id) {
          const movementIds = await this.repository.findMovementIds(
            trx,
            line.movement_group_id,
          );

          for (const movementId of movementIds) {
            try {
              await this.stockMovements.postInternalReversal(
                trx,
                movementId,
                `Reversal of ${receipt.grn_number}: ${reason.trim()}`.slice(
                  0,
                  500,
                ),
                actorUserId,
              );
            } catch (error) {
              throw this.withLineNo(error, line.line_no);
            }
          }
        }

        if (line.order_line_id && new Decimal(line.qty_received).gt(0)) {
          await this.repository.addOrderLineReceived(
            trx,
            line.order_line_id,
            new Decimal(line.qty_received).negated().toFixed(4),
          );
        }
      }

      await this.repository.update(trx, id, {
        status: 'reversed',
        reversed_at: new Date(),
        reversed_by: actorUserId,
        reverse_reason: reason.trim(),
      });

      if (receipt.order_id) {
        await this.orderStatus.recompute(trx, receipt.order_id, actorUserId);
      }

      await this.events.log(trx, {
        type: 'receipt',
        id,
        event: 'reversed',
        from: 'posted',
        to: 'reversed',
        note: reason,
        actorUserId,
      });
    });

    return this.getDetail(id);
  }

  /* ------------------------------ helpers --------------------------- */

  private inScope(scope: DataScope, branchId: string): boolean {
    try {
      assertBranchInScope(scope, branchId);

      return true;
    } catch {
      return false;
    }
  }

  private async getDetail(id: string): Promise<GoodsReceiptDetail> {
    const [view, lines, events, journalEntries] = await Promise.all([
      this.repository.findView(id),
      this.repository.findLineViews(id),
      this.events.list('receipt', id),
      this.repository.findJournalEntries(id),
    ]);

    if (!view) throw this.notFound();

    return { ...view, lines, events, journal_entries: journalEntries };
  }

  private async requireScoped(
    id: string,
    scope: DataScope,
  ): Promise<GoodsReceiptRow> {
    const receipt = await this.repository.findById(id);

    if (!receipt) throw this.notFound();

    assertBranchInScope(scope, receipt.branch_id);

    return receipt;
  }

  private async lockInStatus(
    trx: Knex.Transaction,
    id: string,
    allowed: ReceiptStatus[],
  ): Promise<GoodsReceiptRow> {
    const receipt = await this.repository.lockById(trx, id);

    if (!receipt) throw this.notFound();

    if (!allowed.includes(receipt.status)) {
      throw new ConflictException({
        code: 'INVALID_RECEIPT_STATUS',
        message: `Not allowed while the receipt is ${receipt.status}.`,
        status: receipt.status,
        allowed_statuses: allowed,
      });
    }

    return receipt;
  }

  private async requireSupplier(
    id: string,
    db?: Knex.Transaction,
  ): Promise<ReceiptSupplierRow> {
    const supplier = await this.repository.findSupplier(id, db);

    if (!supplier) {
      throw new NotFoundException({
        code: 'SUPPLIER_NOT_FOUND',
        message: 'Supplier was not found.',
      });
    }

    if (supplier.status !== 'active') {
      throw new UnprocessableEntityException({
        code: 'SUPPLIER_NOT_ACTIVE',
        message: `The supplier is ${supplier.status}.`,
        status: supplier.status,
        blacklist_reason: supplier.blacklist_reason,
      });
    }

    return supplier;
  }

  private async requireWarehouse(
    id: string,
    scope: DataScope,
  ): Promise<ReceiptWarehouseRow> {
    const warehouse = await this.repository.findWarehouse(id);

    if (!warehouse) {
      throw new NotFoundException({
        code: 'WAREHOUSE_NOT_FOUND',
        message: 'Warehouse not found',
      });
    }

    assertBranchInScope(scope, warehouse.branch_id);

    if (warehouse.is_system) {
      throw new UnprocessableEntityException({
        code: 'SYSTEM_WAREHOUSE_LOCKED',
        message: 'System warehouses are used by transfers only.',
      });
    }

    return warehouse;
  }

  private async requireReceivableOrder(id: string): Promise<ReceiptOrderRow> {
    const order = await this.repository.findOrder(id);

    if (!order) {
      throw new NotFoundException({
        code: 'ORDER_NOT_FOUND',
        message: 'Purchase order was not found.',
      });
    }

    if (!RECEIVABLE_ORDER_STATUSES.includes(order.status)) {
      throw this.orderNotReceivable(order.status);
    }

    return order;
  }

  private async prepareLines(
    dtoLines: GoodsReceiptLineDto[],
    order: ReceiptOrderRow | undefined,
    warehouse: ReceiptWarehouseRow,
    branchId: string,
    date: string,
  ): Promise<PreparedReceiptLine[]> {
    const orderLines = new Map<string, ReceiptOrderLineRow>(
      order
        ? (await this.repository.findOrderLines(order.id)).map((line) => [
            line.id,
            line,
          ])
        : [],
    );

    /* free-receipt tax groups (an order line keeps its order tax group) */
    if (!order)
      this.tax.requireCodes(dtoLines.map((line) => line.tax_group_code));

    const rates = await this.tax.ratesFor(
      dtoLines.map((line) => (order ? null : line.tax_group_code)),
      branchId,
      date,
    );
    const prepared: PreparedReceiptLine[] = [];

    for (const [index, line] of dtoLines.entries()) {
      const lineNo = index + 1;
      const accepted = new Decimal(line.qty_received);
      const rejected = new Decimal(line.qty_rejected ?? 0);

      if (accepted.plus(rejected).lte(0)) {
        throw new UnprocessableEntityException({
          code: 'EMPTY_RECEIPT_LINE',
          message: 'A line needs an accepted or a rejected quantity.',
          line_no: lineNo,
        });
      }

      if (line.location_id) {
        const locationWarehouse = await this.repository.findLocationWarehouse(
          line.location_id,
        );

        if (locationWarehouse !== warehouse.id) {
          throw new UnprocessableEntityException({
            code: 'LOCATION_NOT_IN_WAREHOUSE',
            message: 'The shelf does not belong to the receiving warehouse.',
            line_no: lineNo,
          });
        }
      }

      let itemId = line.item_id;
      let uomId = line.uom_id;
      let unitCost: Decimal.Value | undefined = line.unit_cost;
      let taxGroup: string | null = null;
      let taxRate = new Decimal(0);

      if (order) {
        const orderLine = line.order_line_id
          ? orderLines.get(line.order_line_id)
          : undefined;

        if (!line.order_line_id) {
          throw new UnprocessableEntityException({
            code: 'ORDER_LINE_REQUIRED',
            message: 'Every line of an order receipt needs its order_line_id.',
            line_no: lineNo,
          });
        }

        if (!orderLine) {
          throw new UnprocessableEntityException({
            code: 'ORDER_LINE_NOT_FOUND',
            message: 'The line is not on the purchase order.',
            line_no: lineNo,
          });
        }

        itemId = orderLine.item_id;
        uomId = orderLine.uom_id;
        unitCost ??= orderLine.unit_price;
        taxGroup = orderLine.tax_group_code;
        taxRate = new Decimal(orderLine.tax_rate);
      } else {
        if (!itemId || !uomId || unitCost === undefined) {
          throw new UnprocessableEntityException({
            code: 'RECEIPT_LINE_INCOMPLETE',
            message: 'item_id, uom_id and unit_cost are required.',
            line_no: lineNo,
          });
        }

        taxGroup = line.tax_group_code?.trim().toUpperCase() || null;
        taxRate = taxGroup ? (rates.get(taxGroup) ?? new Decimal(0)) : taxRate;
      }

      let rejectCode: string | null = null;

      if (rejected.gt(0)) {
        rejectCode = line.reject_reason_code?.trim().toLowerCase() || null;

        if (!rejectCode) {
          throw new UnprocessableEntityException({
            code: 'REJECT_REASON_REQUIRED',
            message: 'A rejected quantity needs a reject reason code.',
            line_no: lineNo,
          });
        }

        if (!(await this.repository.rejectReasonExists(rejectCode))) {
          throw new UnprocessableEntityException({
            code: 'REJECT_REASON_INVALID',
            message: `Reject reason ${rejectCode} does not exist.`,
            line_no: lineNo,
          });
        }
      }

      prepared.push({
        order_line_id: order ? (line.order_line_id as string) : null,
        item_id: itemId,
        uom_id: uomId,
        qty_received: accepted.toFixed(4),
        qty_rejected: rejected.toFixed(4),
        unit_cost: new Decimal(unitCost).toFixed(4),
        tax_group_code: taxGroup,
        tax_rate: taxRate.toFixed(4),
        batch_no: line.batch_no?.trim() || null,
        expiry_date: line.expiry_date ?? null,
        location_id: line.location_id ?? null,
        reject_reason: line.reject_reason?.trim() || null,
        reject_reason_code: rejectCode,
      });
    }

    return prepared;
  }

  /* N1_PAY: weighed lines are checked against the scale reading and consume it (same transaction) */
  private async applyWeighing(
    trx: Knex.Transaction,
    receiptId: string,
    branchId: string,
    userId: string,
    dtoLines: GoodsReceiptLineDto[],
    prepared: PreparedReceiptLine[],
  ): Promise<void> {
    await this.weighing.applyToReceipt(trx, {
      receiptId,
      branchId,
      userId,
      lines: prepared.map((line, index) => ({
        line_no: index + 1,
        item_id: line.item_id,
        uom_id: line.uom_id,
        quantity: new Decimal(line.qty_received)
          .plus(line.qty_rejected)
          .toFixed(4),
        scale_reading_id: dtoLines[index]?.scale_reading_id ?? null,
      })),
    });
  }

  private withLineNo(error: unknown, lineNo: number): unknown {
    if (error instanceof HttpException) {
      const response = error.getResponse();
      const body =
        typeof response === 'object' && response !== null
          ? { ...(response as Record<string, unknown>), line_no: lineNo }
          : { message: response, line_no: lineNo };

      return new HttpException(body, error.getStatus());
    }

    return error;
  }

  private poRequired(): UnprocessableEntityException {
    return new UnprocessableEntityException({
      code: 'PO_REQUIRED',
      message:
        'Receipts must reference a purchase order (purchasing settings).',
    });
  }

  private orderNotReceivable(status?: string): UnprocessableEntityException {
    return new UnprocessableEntityException({
      code: 'ORDER_NOT_RECEIVABLE',
      message: `Goods cannot be received on an order that is ${status ?? 'missing'}.`,
      status,
      allowed_statuses: RECEIVABLE_ORDER_STATUSES,
    });
  }

  private notFound(): NotFoundException {
    return new NotFoundException({
      code: 'GOODS_RECEIPT_NOT_FOUND',
      message: 'Goods receipt was not found.',
    });
  }
}
