import {
  BadRequestException,
  ConflictException,
  Injectable,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { assertBranchInScope } from '../../auth/authorization/data-scope';
import { normalizePhone } from '../../common/validation/phone';
import type { DataScope } from '../../auth/authorization/data-scope';
import { StockMovementsService } from '../inventory/stock-movements/stock-movements.service';
import type { StockMovement } from '../inventory/stock-movements/stock-movements.types';

import type { GoodsIssueDto } from './dto/goods-issue.dto';
import type { GoodsReceiptDto } from './dto/goods-receipt.dto';
import type { ShipmentDto } from './dto/shipment.dto';
import type { TransferReturnDto } from './dto/transfer-return.dto';
import type { TransferVarianceDto } from './dto/transfer-variance.dto';

import { lineBalance } from './transfer-calc';
import { TransfersRepository } from './transfers.repository';
import { TransfersService } from './transfers.service';
import { TrfPricingService } from './trf-pricing.service';

import { TRF_SOURCE } from './transfers.types';
import type {
  Transfer,
  TransferDetail,
  TransferLine,
  Voucher,
  VoucherType,
} from './transfers.types';

interface TransitTake {
  line: TransferLine;
  qty: Decimal;
  to_warehouse_id: string;
  to_location_id: string | null;
  /* A8: the shelf each batch left from (recall puts it back there) */
  location_by_batch?: Map<string, string | null>;
}

/*
 * TRF — stock vouchers. Every voucher moves stock in ONE transaction
 * with its gapless number (BR-TRF-07 / 14):
 *   GIV source → in transit · GRV in transit → destination
 *   RTV in transit → source · WOF write-off from in transit (waste)
 *   REV reversal of a closed transfer
 * Postings: Dr goods in transit / Cr inventory and back (same cost);
 * write-off Dr waste / Cr goods in transit.
 */
@Injectable()
export class TransferVouchersService {
  constructor(
    private readonly transfersRepository: TransfersRepository,
    private readonly transfersService: TransfersService,
    private readonly stockMovementsService: StockMovementsService,
    private readonly pricing: TrfPricingService,
  ) {}

  /*
   * FR-TRF-007 / 008 / BR-TRF-07 — goods issue voucher.
   */
  async issueGoods(
    id: string,
    dto: GoodsIssueDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<TransferDetail> {
    const current = await this.transfersService.getVisibleTransfer(id, scope);

    assertBranchInScope(scope, current.source_branch_id);

    await this.transfersRepository.transaction(async (trx) => {
      const transfer = await this.transfersService.lockInStatus(trx, id, [
        'approved',
      ]);
      const lines = await this.transfersRepository.findLines(trx, transfer.id);
      const transit = await this.getTransit(trx);

      const sent = new Map((dto.lines ?? []).map((row) => [row.line_id, row]));

      for (const lineId of sent.keys()) {
        if (!lines.some((line) => line.id === lineId)) {
          throw this.lineNotFound(lineId);
        }
      }

      const plan: { line: TransferLine; qty: Decimal; short: string | null }[] =
        [];

      for (const line of lines) {
        const requested = new Decimal(line.requested_qty);
        const entry = sent.get(line.id);
        const qty = entry ? new Decimal(entry.qty) : requested;

        if (qty.isNegative()) {
          throw new BadRequestException(['qty cannot be negative.']);
        }

        /*
         * BR-TRF-07 — never more than approved.
         */
        if (qty.gt(requested)) {
          throw new UnprocessableEntityException({
            code: 'ISSUE_QTY_EXCEEDS_APPROVED',
            message: 'Issued quantity cannot exceed the approved quantity.',
            line_id: line.id,
            approved_qty: requested.toFixed(4),
          });
        }

        /*
         * FR-TRF-013 — requested vs sent difference needs a reason.
         */
        const short = entry?.short_reason?.trim() ?? null;

        if (qty.lt(requested) && !short) {
          throw new UnprocessableEntityException({
            code: 'SHORT_REASON_REQUIRED',
            message: 'A reason is required when less than approved is issued.',
            line_id: line.id,
          });
        }

        plan.push({ line, qty, short: qty.lt(requested) ? short : null });
      }

      if (plan.every((row) => row.qty.isZero())) {
        throw new UnprocessableEntityException({
          code: 'NOTHING_TO_ISSUE',
          message: 'At least one line must be issued.',
        });
      }

      const voucher = await this.createVoucher(
        trx,
        transfer,
        'GIV',
        transfer.source_branch_id,
        dto.notes,
        actorUserId,
      );

      for (const row of plan) {
        if (row.qty.gt(0)) {
          const movements =
            await this.stockMovementsService.postInternalTransfer(
              trx,
              {
                item_id: row.line.item_id,
                from_warehouse_id: transfer.source_warehouse_id,
                from_location_id: row.line.from_location_id ?? undefined,
                batch_id: row.line.batch_id ?? undefined,
                to_warehouse_id: transit.id,
                to_location_id: transit.shelf_id,
                qty: row.qty.toFixed(4),
                source_type: TRF_SOURCE.issue,
                source_ref_id: voucher.id,
                reason: voucher.voucher_number,
              },
              actorUserId,
            );

          await this.recordVoucherLines(
            trx,
            voucher.id,
            row.line.id,
            movements,
            transfer.source_warehouse_id,
          );
        }

        await this.transfersRepository.updateLine(trx, row.line.id, {
          issued_qty: row.qty.toFixed(4),
          short_reason: row.short,
          reserved_qty: 0,
        });
      }

      await this.transfersRepository.updateTransfer(trx, transfer.id, {
        status: 'in_transit',
        issued_at: new Date(),
        issued_by: actorUserId,
        ...this.shipmentChanges(dto.shipment),
      });

      /* FR-TRF-017 / 018 — Due-To / Due-From at the policy price */
      await this.pricing.recordIssue(trx, transfer, voucher.id, actorUserId);

      await this.transfersService.logEvent(
        trx,
        transfer.id,
        'goods_issued',
        transfer.status,
        'in_transit',
        actorUserId,
        null,
        voucher.id,
      );
    });

    return this.transfersService.getDetail(id);
  }

  /*
   * FR-TRF-009 — transport / tracking data.
   */
  async updateShipment(
    id: string,
    dto: ShipmentDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<TransferDetail> {
    const current = await this.transfersService.getVisibleTransfer(id, scope);

    assertBranchInScope(scope, current.source_branch_id);

    const changes = this.shipmentChanges(dto);

    if (Object.keys(changes).length === 0) {
      throw new BadRequestException({
        code: 'NOTHING_TO_UPDATE',
        message: 'No shipment field was sent.',
      });
    }

    await this.transfersRepository.transaction(async (trx) => {
      const transfer = await this.transfersService.lockInStatus(trx, id, [
        'approved',
        'in_transit',
      ]);

      await this.transfersRepository.updateTransfer(trx, transfer.id, {
        ...changes,
        updated_at: new Date(),
        updated_by: actorUserId,
      });

      await this.transfersService.logEvent(
        trx,
        transfer.id,
        'shipment_updated',
        transfer.status,
        transfer.status,
        actorUserId,
      );
    });

    return this.transfersService.getDetail(id);
  }

  /*
   * FR-TRF-010 / 011 — goods receipt voucher (team lead: destination
   * stock increases at once). Rejected quantities stay in transit until
   * returned (RTV) or written off (WOF).
   */
  async receiveGoods(
    id: string,
    dto: GoodsReceiptDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<TransferDetail> {
    const current = await this.transfersService.getVisibleTransfer(id, scope);

    assertBranchInScope(scope, current.destination_branch_id);

    await this.transfersRepository.transaction(async (trx) => {
      const transfer = await this.transfersService.lockInStatus(trx, id, [
        'in_transit',
      ]);
      const lines = await this.transfersRepository.findLines(trx, transfer.id);
      const byId = new Map(lines.map((line) => [line.id, line]));

      const takes: TransitTake[] = [];
      const rejections: { line: TransferLine; qty: Decimal; reason: string }[] =
        [];

      for (const entry of this.uniqueLines(dto.lines)) {
        const line = byId.get(entry.line_id);

        if (!line) {
          throw this.lineNotFound(entry.line_id);
        }

        const received = new Decimal(entry.received_qty);
        const rejected = new Decimal(entry.rejected_qty ?? 0);

        if (received.isNegative() || rejected.isNegative()) {
          throw new BadRequestException(['Quantities cannot be negative.']);
        }

        const awaiting = lineBalance(line).awaitingReceipt;

        if (received.plus(rejected).gt(awaiting)) {
          throw new UnprocessableEntityException({
            code: 'RECEIPT_QTY_EXCEEDS_IN_TRANSIT',
            message:
              'Received + rejected cannot exceed the quantity in transit.',
            line_id: line.id,
            awaiting_receipt_qty: awaiting.toFixed(4),
          });
        }

        /*
         * BR-TRF-09 — classified reason for every rejection.
         */
        if (rejected.gt(0)) {
          if (!entry.rejection_reason) {
            throw new UnprocessableEntityException({
              code: 'REJECTION_REASON_REQUIRED',
              message: 'A classified rejection_reason is required.',
              line_id: line.id,
            });
          }

          rejections.push({
            line,
            qty: rejected,
            reason: entry.rejection_reason,
          });
        }

        if (received.gt(0)) {
          takes.push({
            line,
            qty: received,
            to_warehouse_id: transfer.destination_warehouse_id,
            to_location_id: entry.to_location_id ?? null,
          });
        }
      }

      if (takes.length === 0 && rejections.length === 0) {
        throw new UnprocessableEntityException({
          code: 'NOTHING_TO_RECEIVE',
          message: 'Send a received or rejected quantity.',
        });
      }

      let voucher: Voucher | null = null;

      if (takes.length > 0) {
        voucher = await this.createVoucher(
          trx,
          transfer,
          'GRV',
          transfer.destination_branch_id,
          dto.notes,
          actorUserId,
        );

        await this.takeFromTransit(
          trx,
          voucher,
          takes,
          TRF_SOURCE.receipt,
          actorUserId,
        );

        for (const take of takes) {
          await this.transfersRepository.updateLine(trx, take.line.id, {
            received_qty: new Decimal(take.line.received_qty)
              .plus(take.qty)
              .toFixed(4),
          });
        }
      }

      for (const rejection of rejections) {
        await this.transfersRepository.updateLine(trx, rejection.line.id, {
          rejected_qty: new Decimal(rejection.line.rejected_qty)
            .plus(rejection.qty)
            .toFixed(4),
          rejection_reason: rejection.reason,
        });
      }

      await this.transfersService.logEvent(
        trx,
        transfer.id,
        rejections.length > 0 ? 'received_with_rejection' : 'received',
        transfer.status,
        transfer.status,
        actorUserId,
        dto.notes?.trim() ?? null,
        voucher?.id ?? null,
      );

      await this.markReceivedIfDone(trx, transfer, actorUserId);
    });

    return this.transfersService.getDetail(id);
  }

  /*
   * FR-TRF-012 — return in-transit goods (rejected or not) to the source.
   */
  async returnGoods(
    id: string,
    dto: TransferReturnDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<TransferDetail> {
    const current = await this.transfersService.getVisibleTransfer(id, scope);

    /*
     * Pending_Changes D11 — returns and variance classification are
     * done by the destination branch (the one that received).
     */
    assertBranchInScope(scope, current.destination_branch_id);

    await this.transfersRepository.transaction(async (trx) => {
      const transfer = await this.transfersService.lockInStatus(trx, id, [
        'in_transit',
      ]);
      const lines = await this.transfersRepository.findLines(trx, transfer.id);
      const byId = new Map(lines.map((line) => [line.id, line]));

      const takes: TransitTake[] = [];

      for (const entry of this.uniqueLines(dto.lines)) {
        const line = byId.get(entry.line_id);

        if (!line) {
          throw this.lineNotFound(entry.line_id);
        }

        const qty = this.positiveQty(entry.qty, line.id);
        this.assertWithinTransit(line, qty);

        takes.push({
          line,
          qty,
          to_warehouse_id: transfer.source_warehouse_id,
          to_location_id: entry.to_location_id ?? line.from_location_id,
        });
      }

      const voucher = await this.createVoucher(
        trx,
        transfer,
        'RTV',
        transfer.source_branch_id,
        dto.reason,
        actorUserId,
      );

      await this.takeFromTransit(
        trx,
        voucher,
        takes,
        TRF_SOURCE.return,
        actorUserId,
      );

      for (const take of takes) {
        await this.transfersRepository.updateLine(trx, take.line.id, {
          returned_qty: new Decimal(take.line.returned_qty)
            .plus(take.qty)
            .toFixed(4),
        });
      }

      await this.transfersService.logEvent(
        trx,
        transfer.id,
        'returned',
        transfer.status,
        transfer.status,
        actorUserId,
        dto.reason.trim(),
        voucher.id,
      );

      await this.markReceivedIfDone(trx, transfer, actorUserId);
    });

    return this.transfersService.getDetail(id);
  }

  /*
   * FR-TRF-014 — classified loss in transit, written off as waste
   * (Dr waste / Cr goods in transit).
   */
  async classifyVariances(
    id: string,
    dto: TransferVarianceDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<TransferDetail> {
    const current = await this.transfersService.getVisibleTransfer(id, scope);

    /*
     * Pending_Changes D11 — returns and variance classification are
     * done by the destination branch (the one that received).
     */
    assertBranchInScope(scope, current.destination_branch_id);

    await this.transfersRepository.transaction(async (trx) => {
      const transfer = await this.transfersService.lockInStatus(trx, id, [
        'in_transit',
      ]);
      const lines = await this.transfersRepository.findLines(trx, transfer.id);
      const byId = new Map(lines.map((line) => [line.id, line]));
      const transit = await this.getTransit(trx);

      const entries = this.uniqueLines(dto.lines).map((entry) => {
        const line = byId.get(entry.line_id);

        if (!line) {
          throw this.lineNotFound(entry.line_id);
        }

        const qty = this.positiveQty(entry.qty, line.id);
        this.assertWithinTransit(line, qty);

        return { entry, line, qty };
      });

      const voucher = await this.createVoucher(
        trx,
        transfer,
        'WOF',
        transfer.destination_branch_id,
        null,
        actorUserId,
      );

      for (const { entry, line, qty } of entries) {
        let remaining = qty;

        for (const part of await this.transfersRepository.findTransitParts(
          trx,
          line.id,
        )) {
          if (!remaining.gt(0)) {
            break;
          }

          const take = Decimal.min(remaining, new Decimal(part.qty));

          const movements =
            await this.stockMovementsService.postInternalAdjustment(
              trx,
              {
                item_id: line.item_id,
                warehouse_id: transit.id,
                location_id: transit.shelf_id,
                batch_id: part.batch_id,
                qty_signed: take.negated().toFixed(4),
                reason: `${voucher.voucher_number} — ${entry.variance_type}`,
                source_type: TRF_SOURCE.writeOff,
                source_ref_id: voucher.id,
                movement_type: 'waste',
                allow_system_warehouse: true,
              },
              actorUserId,
              this.fullScope(),
            );

          const row = movements[0];

          await this.transfersRepository.insertVoucherLine(trx, {
            voucher_id: voucher.id,
            transfer_line_id: line.id,
            batch_id: part.batch_id,
            location_id: transit.shelf_id,
            qty: take.toFixed(4),
            unit_cost: row?.unit_cost ?? null,
            movement_group_id: row?.movement_group_id ?? null,
            variance_type: entry.variance_type,
            notes: entry.notes?.trim() ?? null,
          });

          remaining = remaining.minus(take);
        }

        if (remaining.gt(0)) {
          throw this.transitMismatch(line.id);
        }

        await this.transfersRepository.updateLine(trx, line.id, {
          written_off_qty: new Decimal(line.written_off_qty)
            .plus(qty)
            .toFixed(4),
        });
      }

      await this.transfersService.logEvent(
        trx,
        transfer.id,
        'variance_written_off',
        transfer.status,
        transfer.status,
        actorUserId,
        null,
        voucher.id,
      );

      await this.markReceivedIfDone(trx, transfer, actorUserId);
    });

    return this.transfersService.getDetail(id);
  }

  /*
   * FR-TRF-015 / BR-TRF-10 — close once nothing is left in transit.
   */
  async finalize(
    id: string,
    actorUserId: string,
    scope: DataScope,
  ): Promise<TransferDetail> {
    const current = await this.transfersService.getVisibleTransfer(id, scope);

    assertBranchInScope(scope, current.destination_branch_id);

    await this.transfersRepository.transaction(async (trx) => {
      const transfer = await this.transfersService.lockInStatus(trx, id, [
        'received',
      ]);

      await this.transfersRepository.updateTransfer(trx, transfer.id, {
        status: 'closed',
        closed_at: new Date(),
        closed_by: actorUserId,
      });

      await this.transfersService.logEvent(
        trx,
        transfer.id,
        'closed',
        transfer.status,
        'closed',
        actorUserId,
      );
    });

    return this.transfersService.getDetail(id);
  }

  /*
   * FR-TRF-023 — recall a shipment before anything is received:
   * everything in transit goes back to the source, transfer cancelled.
   */
  async recallShipment(
    id: string,
    reason: string,
    actorUserId: string,
    scope: DataScope,
  ): Promise<TransferDetail> {
    const current = await this.transfersService.getVisibleTransfer(id, scope);

    assertBranchInScope(scope, current.source_branch_id);

    await this.transfersRepository.transaction(async (trx) => {
      const transfer = await this.transfersService.lockInStatus(trx, id, [
        'in_transit',
      ]);
      const lines = await this.transfersRepository.findLines(trx, transfer.id);

      if (lines.some((line) => new Decimal(line.received_qty).gt(0))) {
        throw new ConflictException({
          code: 'SHIPMENT_ALREADY_RECEIVED',
          message:
            'Part of the shipment was received. Use returns instead of a recall.',
        });
      }

      const takes: TransitTake[] = [];

      for (const line of lines) {
        const qty = lineBalance(line).inTransit;

        if (!qty.gt(0)) continue;

        takes.push({
          line,
          qty,
          to_warehouse_id: transfer.source_warehouse_id,
          to_location_id: await this.returnShelf(
            trx,
            transfer.source_warehouse_id,
            line.item_id,
            line.from_location_id,
          ),
          location_by_batch: await this.issuedShelves(
            trx,
            line.id,
            transfer.source_warehouse_id,
            line.item_id,
          ),
        });
      }

      let voucherId: string | null = null;

      if (takes.length > 0) {
        const voucher = await this.createVoucher(
          trx,
          transfer,
          'RTV',
          transfer.source_branch_id,
          reason,
          actorUserId,
        );

        voucherId = voucher.id;

        await this.takeFromTransit(
          trx,
          voucher,
          takes,
          TRF_SOURCE.return,
          actorUserId,
        );

        for (const take of takes) {
          await this.transfersRepository.updateLine(trx, take.line.id, {
            returned_qty: new Decimal(take.line.returned_qty)
              .plus(take.qty)
              .toFixed(4),
          });
        }
      }

      await this.transfersRepository.updateTransfer(trx, transfer.id, {
        status: 'cancelled',
        cancelled_at: new Date(),
        cancelled_by: actorUserId,
        cancel_reason: reason.trim(),
      });

      await this.transfersService.logEvent(
        trx,
        transfer.id,
        'recalled',
        transfer.status,
        'cancelled',
        actorUserId,
        reason.trim(),
        voucherId,
      );
    });

    return this.transfersService.getDetail(id);
  }

  /*
   * FR-TRF-024 / BR-TRF-15 — reverse a closed transfer: every stock
   * movement is mirrored (newest first) with its journal entry; the
   * documents stay. A reversed transfer cannot be reversed again.
   */
  async reverseTransfer(
    id: string,
    reason: string,
    actorUserId: string,
  ): Promise<TransferDetail> {
    await this.transfersRepository.transaction(async (trx) => {
      const transfer = await this.transfersService.lockInStatus(trx, id, [
        'closed',
      ]);

      const voucher = await this.createVoucher(
        trx,
        transfer,
        'REV',
        transfer.source_branch_id,
        reason,
        actorUserId,
      );

      const groups = await this.transfersRepository.findGroupsForReversal(
        trx,
        transfer.id,
      );

      for (const group of groups) {
        if (group.voucher_type === 'WOF') {
          const ids = await this.transfersRepository.findMovementIdsOfGroup(
            trx,
            group.movement_group_id,
          );

          for (const movementId of ids) {
            await this.stockMovementsService.postInternalReversal(
              trx,
              movementId,
              `${voucher.voucher_number} — ${reason.trim()}`,
              actorUserId,
            );
          }
        } else {
          await this.stockMovementsService.reverseInternalTransferGroup(
            trx,
            group.movement_group_id,
            TRF_SOURCE.reversal,
            voucher.id,
            `${voucher.voucher_number} — ${reason.trim()}`,
            actorUserId,
          );
        }
      }

      await this.transfersRepository.updateTransfer(trx, transfer.id, {
        status: 'reversed',
        reversed_at: new Date(),
        reversed_by: actorUserId,
        reverse_reason: reason.trim(),
      });

      await this.transfersService.logEvent(
        trx,
        transfer.id,
        'reversed',
        transfer.status,
        'reversed',
        actorUserId,
        reason.trim(),
        voucher.id,
      );
    });

    return this.transfersService.getDetail(id);
  }

  /*
   * A8: the shelf a returned / recalled item goes back to. The shelf it
   * left from; if that shelf is archived, the item's default shelf in the
   * warehouse, else the first active shelf. null only when the warehouse
   * has no active shelf at all.
   */
  private async returnShelf(
    trx: Knex.Transaction,
    warehouseId: string,
    itemId: string,
    original: string | null,
  ): Promise<string | null> {
    const active = async (id: string): Promise<boolean> => {
      const row = await trx('whs_locations')
        .withSchema('app')
        .where({ id, warehouse_id: warehouseId, is_active: true })
        .select<{ id: string }[]>('id')
        .first();

      return !!row;
    };

    if (original && (await active(original))) return original;

    const preferred = await trx('inv_item_default_locations')
      .withSchema('app')
      .where({ item_id: itemId, warehouse_id: warehouseId })
      .select<{ location_id: string }[]>('location_id')
      .first();

    if (preferred && (await active(preferred.location_id))) {
      return preferred.location_id;
    }

    const first = await trx('whs_locations')
      .withSchema('app')
      .where({ warehouse_id: warehouseId, is_active: true })
      .orderBy('code')
      .select<{ id: string }[]>('id')
      .first();

    return first?.id ?? null;
  }

  /* A8: batch -> the shelf the goods were issued from (from the issue voucher lines) */
  private async issuedShelves(
    trx: Knex.Transaction,
    transferLineId: string,
    warehouseId: string,
    itemId: string,
  ): Promise<Map<string, string | null>> {
    const rows = await trx('trf_voucher_lines as vl')
      .withSchema('app')
      .join('trf_vouchers as v', 'v.id', 'vl.voucher_id')
      .where('vl.transfer_line_id', transferLineId)
      .where('v.voucher_type', 'GIV')
      .whereNotNull('vl.location_id')
      .select<{ batch_id: string | null; location_id: string }[]>(
        'vl.batch_id',
        'vl.location_id',
      );
    const result = new Map<string, string | null>();

    for (const row of rows) {
      result.set(
        row.batch_id ?? '',
        await this.returnShelf(trx, warehouseId, itemId, row.location_id),
      );
    }

    return result;
  }

  /*
   * Takes each quantity out of transit batch by batch (earliest expiry
   * first, only this transfer's batches) to the target warehouse.
   */
  private async takeFromTransit(
    trx: Knex.Transaction,
    voucher: Voucher,
    takes: TransitTake[],
    sourceType: string,
    actorUserId: string,
  ): Promise<void> {
    const transit = await this.getTransit(trx);

    for (const take of takes) {
      let remaining = take.qty;

      for (const part of await this.transfersRepository.findTransitParts(
        trx,
        take.line.id,
      )) {
        if (!remaining.gt(0)) {
          break;
        }

        const qty = Decimal.min(remaining, new Decimal(part.qty));

        const movements = await this.stockMovementsService.postInternalTransfer(
          trx,
          {
            item_id: take.line.item_id,
            from_warehouse_id: transit.id,
            from_location_id: transit.shelf_id,
            batch_id: part.batch_id,
            to_warehouse_id: take.to_warehouse_id,
            to_location_id:
              take.location_by_batch?.get(part.batch_id ?? '') ??
              take.to_location_id,
            qty: qty.toFixed(4),
            source_type: sourceType,
            source_ref_id: voucher.id,
            reason: voucher.voucher_number,
          },
          actorUserId,
        );

        await this.recordVoucherLines(
          trx,
          voucher.id,
          take.line.id,
          movements,
          take.to_warehouse_id,
        );

        remaining = remaining.minus(qty);
      }

      if (remaining.gt(0)) {
        throw this.transitMismatch(take.line.id);
      }
    }
  }

  /*
   * One voucher line per batch; location = the shelf on the
   * non-transit side.
   */
  private async recordVoucherLines(
    trx: Knex.Transaction,
    voucherId: string,
    transferLineId: string,
    movements: StockMovement[],
    sideWarehouseId: string,
  ): Promise<void> {
    for (const row of movements) {
      if (row.warehouse_id !== sideWarehouseId) {
        continue;
      }

      await this.transfersRepository.insertVoucherLine(trx, {
        voucher_id: voucherId,
        transfer_line_id: transferLineId,
        batch_id: row.batch_id,
        location_id: row.location_id,
        qty: new Decimal(row.qty_signed).abs().toFixed(4),
        unit_cost: row.unit_cost,
        movement_group_id: row.movement_group_id,
      });
    }
  }

  private async markReceivedIfDone(
    trx: Knex.Transaction,
    transfer: Transfer,
    actorUserId: string,
  ): Promise<void> {
    const lines = await this.transfersRepository.findLines(trx, transfer.id);

    if (lines.every((line) => lineBalance(line).inTransit.isZero())) {
      await this.transfersRepository.updateTransfer(trx, transfer.id, {
        status: 'received',
        received_at: new Date(),
      });

      await this.transfersService.logEvent(
        trx,
        transfer.id,
        'fully_received',
        'in_transit',
        'received',
        actorUserId,
      );
    }
  }

  private async createVoucher(
    trx: Knex.Transaction,
    transfer: Transfer,
    type: Exclude<VoucherType, 'TRQ'>,
    branchId: string | null,
    notes: string | null | undefined,
    actorUserId: string,
  ): Promise<Voucher> {
    const number = await this.transfersRepository.nextNumber(
      trx,
      type,
      branchId,
    );

    return this.transfersRepository.insertVoucher(trx, {
      transfer_id: transfer.id,
      voucher_type: type,
      voucher_number: number,
      branch_id: branchId,
      notes: notes?.trim() || null,
      created_by: actorUserId,
    });
  }

  private async getTransit(
    trx: Knex.Transaction,
  ): Promise<{ id: string; shelf_id: string }> {
    const transit = await this.transfersRepository.findTransitWarehouse(trx);

    if (!transit?.shelf_id) {
      throw new UnprocessableEntityException({
        code: 'TRANSIT_WAREHOUSE_MISSING',
        message: 'The in-transit system warehouse (with its shelf) is missing.',
      });
    }

    return { id: transit.id, shelf_id: transit.shelf_id };
  }

  private shipmentChanges(
    dto: ShipmentDto | undefined,
  ): Record<string, unknown> {
    const changes: Record<string, unknown> = {};

    if (!dto) {
      return changes;
    }

    if (dto.driver_phone !== undefined) {
      dto.driver_phone = normalizePhone(dto.driver_phone, 'driver_phone');
    }

    for (const field of [
      'carrier_name',
      'vehicle_no',
      'driver_name',
      'driver_phone',
      'tracking_ref',
      'shipment_notes',
    ] as const) {
      const value = dto[field];

      if (value !== undefined) {
        changes[field] = value?.trim() || null;
      }
    }

    if (dto.expected_arrival_at !== undefined) {
      changes.expected_arrival_at = dto.expected_arrival_at
        ? new Date(dto.expected_arrival_at)
        : null;
    }

    return changes;
  }

  private uniqueLines<T extends { line_id: string }>(entries: T[]): T[] {
    const seen = new Set<string>();

    for (const entry of entries) {
      if (seen.has(entry.line_id)) {
        throw new BadRequestException({
          code: 'DUPLICATE_LINE',
          message: 'The same line_id is sent twice.',
          line_id: entry.line_id,
        });
      }

      seen.add(entry.line_id);
    }

    return entries;
  }

  private positiveQty(value: number, lineId: string): Decimal {
    const qty = new Decimal(value);

    if (!qty.gt(0)) {
      throw new UnprocessableEntityException({
        code: 'INVALID_QTY',
        message: 'qty must be greater than zero.',
        line_id: lineId,
      });
    }

    return qty;
  }

  private assertWithinTransit(line: TransferLine, qty: Decimal): void {
    const inTransit = lineBalance(line).inTransit;

    if (qty.gt(inTransit)) {
      throw new UnprocessableEntityException({
        code: 'QTY_EXCEEDS_IN_TRANSIT',
        message: 'Quantity exceeds what is in transit for this line.',
        line_id: line.id,
        in_transit_qty: inTransit.toFixed(4),
      });
    }
  }

  private fullScope(): DataScope {
    return { all_branches: true, branch_ids: [], excluded_branch_ids: [] };
  }

  private lineNotFound(lineId: string): UnprocessableEntityException {
    return new UnprocessableEntityException({
      code: 'TRANSFER_LINE_NOT_FOUND',
      message: 'This line does not belong to the transfer.',
      line_id: lineId,
    });
  }

  private transitMismatch(lineId: string): ConflictException {
    return new ConflictException({
      code: 'TRANSIT_STOCK_MISMATCH',
      message: 'In-transit stock of this line does not match its vouchers.',
      line_id: lineId,
    });
  }
}
