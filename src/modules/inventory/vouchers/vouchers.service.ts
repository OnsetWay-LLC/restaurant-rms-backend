import {
  ConflictException,
  HttpException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import type { AuthorizationAssignment } from '../../../auth/authorization/authorization.types';
import { hasPermissionForBranch } from '../../../auth/authorization/permission-check';

import { ApprovalsService } from '../../approvals/approvals.service';
import type {
  ApprovalActor,
  ApprovalDocument,
} from '../../approvals/approvals.types';
import { NotificationsService } from '../../notifications/notifications.service';
import type { CreateStockMovementDto } from '../stock-movements/dto/create-stock-movement.dto';
import { StockMovementsService } from '../stock-movements/stock-movements.service';
import type {
  CreatableStockMovementType,
  StockMovement,
} from '../stock-movements/stock-movements.types';

import type { CreateVoucherDto } from './dto/create-voucher.dto';
import type { ListVouchersQueryDto } from './dto/list-vouchers-query.dto';
import type { UpdateVoucherDto } from './dto/update-voucher.dto';
import type { VoucherLineDto } from './dto/voucher-line.dto';

import { VoucherTypesService } from './voucher-types.service';
import { VouchersRepository } from './vouchers.repository';
import { SupplyLinksPolicyService } from '../warehouse-supply-links/supply-links-policy.service';

import type {
  InventoryVoucher,
  InventoryVoucherDetail,
  InventoryVoucherLine,
  VoucherListResult,
  VoucherStatus,
  VoucherType,
  VoucherWarehouseRow,
} from './vouchers.types';

const SOURCE_TYPE = 'voucher';

function toDateString(value: unknown): string | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }

  if (value instanceof Date) {
    return value.toISOString().slice(0, 10);
  }

  return typeof value === 'string' ? value.slice(0, 10) : undefined;
}

/*
 * Inventory vouchers — numbered in / out documents with lines.
 * draft → posted (same user may post) · draft → cancelled ·
 * posted → reversed. Posting = one stock movement per line (same rules
 * as POST /inventory/movements) + its journal entry, all in one
 * transaction: if one line fails, nothing is posted.
 */
@Injectable()
export class VouchersService {
  constructor(
    private readonly vouchersRepository: VouchersRepository,
    private readonly voucherTypesService: VoucherTypesService,
    private readonly stockMovementsService: StockMovementsService,
    private readonly notifications: NotificationsService,
    private readonly supplyLinks: SupplyLinksPolicyService,
    private readonly approvals: ApprovalsService,
  ) {}

  async createVoucher(
    dto: CreateVoucherDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<InventoryVoucherDetail> {
    const type = await this.getActiveType(dto.voucher_type_id);
    const warehouse = await this.getWarehouse(dto.warehouse_id, scope);

    await this.assertSupplier(type, dto.supplier_id ?? null, warehouse.id);

    const lines = await this.prepareLines(dto.lines, type, warehouse.id);

    const id = await this.vouchersRepository.transaction(async (trx) => {
      const number = await this.vouchersRepository.nextNumber(
        trx,
        type,
        warehouse.branch_id,
      );

      const voucher = await this.vouchersRepository.insertVoucher(trx, {
        voucher_number: number,
        direction: type.direction,
        voucher_type_id: type.id,
        warehouse_id: warehouse.id,
        branch_id: warehouse.branch_id,
        supplier_id: dto.supplier_id ?? null,
        reference_no: dto.reference_no?.trim() ?? null,
        notes: dto.notes?.trim() ?? null,
        status: 'draft',
        created_by: actorUserId,
      });

      await this.vouchersRepository.replaceLines(
        trx,
        voucher.id,
        lines.map((line, index) => ({
          ...line,
          voucher_id: voucher.id,
          line_no: index + 1,
        })),
      );

      /*
       * NTF — a draft waits for whoever can post it (closed on post /
       * cancel). With an approval policy the approvers are told on
       * submit instead.
       */
      if (await this.approvals.requiresApproval(trx, 'inv_voucher', type.id)) {
        return voucher.id;
      }

      await this.notifications.notify(trx, {
        type: 'inventory.voucher_pending',
        params: {
          voucher_number: number,
          direction: type.direction,
          voucher_type_name: type.name,
          warehouse_name: await this.notifications.warehouseName(
            trx,
            warehouse.id,
          ),
          lines_count: lines.length,
        },
        entity: { kind: 'inventory_voucher', id: voucher.id, label: number },
        branchId: warehouse.branch_id,
        actorUserId,
        recipients: {
          permissions: [
            { code: 'inv.voucher.post', branchId: warehouse.branch_id },
          ],
        },
        groupKey: `inventory.voucher_pending:${warehouse.branch_id ?? '-'}`,
        dedupeKey: `inventory.voucher_pending:${voucher.id}`,
      });

      return voucher.id;
    });

    return this.getDetail(id);
  }

  async listVouchers(
    query: ListVouchersQueryDto,
    scope: DataScope,
  ): Promise<VoucherListResult> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    const filters = {
      direction: query.direction,
      status: query.status,
      voucher_type_id: query.voucher_type_id,
      warehouse_id: query.warehouse_id,
      search: query.search?.trim() || undefined,
      date_from: query.date_from,
      date_to: query.date_to,
      limit,
      offset: (page - 1) * limit,
    };

    const [items, total] = await Promise.all([
      this.vouchersRepository.findMany(filters, scope),
      this.vouchersRepository.count(filters, scope),
    ]);

    return { items, total, page, limit };
  }

  async getVoucher(
    id: string,
    scope: DataScope,
  ): Promise<InventoryVoucherDetail> {
    await this.getScopedVoucher(id, scope);

    return this.getDetail(id);
  }

  /*
   * Draft only. lines (when sent) replaces every line.
   */
  async updateVoucher(
    id: string,
    dto: UpdateVoucherDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<InventoryVoucherDetail> {
    const current = await this.getScopedVoucher(id, scope);

    const typeId = dto.voucher_type_id ?? current.voucher_type_id;
    const type =
      typeId === current.voucher_type_id
        ? await this.voucherTypesService.getType(typeId)
        : await this.getActiveType(typeId);

    if (type.direction !== current.direction) {
      throw new UnprocessableEntityException({
        code: 'VOUCHER_DIRECTION_MISMATCH',
        message: 'An in voucher cannot become an out voucher (or the reverse).',
      });
    }

    const warehouse = await this.getWarehouse(
      dto.warehouse_id ?? current.warehouse_id,
      scope,
    );

    const supplierId =
      dto.supplier_id === undefined ? current.supplier_id : dto.supplier_id;

    await this.assertSupplier(type, supplierId, warehouse.id);

    await this.vouchersRepository.transaction(async (trx) => {
      const voucher = await this.lockInStatus(trx, id, ['draft']);

      const lineInput: VoucherLineDto[] =
        dto.lines ??
        (await this.vouchersRepository.findLines(trx, voucher.id)).map((line) =>
          this.lineToDto(line),
        );

      const lines = await this.prepareLines(lineInput, type, warehouse.id);

      const changes: Record<string, unknown> = {
        voucher_type_id: type.id,
        warehouse_id: warehouse.id,
        branch_id: warehouse.branch_id,
        supplier_id: supplierId,
        updated_at: new Date(),
        updated_by: actorUserId,
      };

      if (dto.reference_no !== undefined) {
        changes.reference_no = dto.reference_no?.trim() || null;
      }

      if (dto.notes !== undefined) {
        changes.notes = dto.notes?.trim() || null;
      }

      await this.vouchersRepository.updateVoucher(trx, voucher.id, changes);

      await this.vouchersRepository.replaceLines(
        trx,
        voucher.id,
        lines.map((line, index) => ({
          ...line,
          voucher_id: voucher.id,
          line_no: index + 1,
        })),
      );
    });

    return this.getDetail(id);
  }

  /*
   * Post every line to stock + accounting in one transaction.
   */
  async postVoucher(
    id: string,
    actorUserId: string,
    scope: DataScope,
    assignments: AuthorizationAssignment[],
  ): Promise<InventoryVoucherDetail> {
    await this.getScopedVoucher(id, scope);

    await this.vouchersRepository.transaction(async (trx) => {
      const voucher = await this.lockInStatus(trx, id, ['draft']);
      const type = await this.voucherTypesService.getType(
        voucher.voucher_type_id,
      );

      if (!type.is_active) {
        throw this.typeInactive();
      }

      /*
       * APR — the owner's policy: submit, then the last approver's
       * signature posts the voucher.
       */
      if (await this.approvals.requiresApproval(trx, 'inv_voucher', type.id)) {
        throw new UnprocessableEntityException({
          code: 'APPROVAL_REQUIRED',
          message:
            'This voucher type needs approval: submit it, the last approval posts it.',
        });
      }

      await this.postInTrx(trx, voucher, type, actorUserId, scope, assignments);
    });

    return this.getDetail(id);
  }

  /*
   * APR — draft → pending_approval; the approvers of level 1 are told.
   */
  async submitVoucher(
    id: string,
    actorUserId: string,
    scope: DataScope,
  ): Promise<InventoryVoucherDetail> {
    await this.getScopedVoucher(id, scope);

    await this.vouchersRepository.transaction(async (trx) => {
      const voucher = await this.lockInStatus(trx, id, ['draft']);
      const type = await this.voucherTypesService.getType(
        voucher.voucher_type_id,
      );

      if (!type.is_active) {
        throw this.typeInactive();
      }

      if (
        !(await this.approvals.requiresApproval(trx, 'inv_voucher', type.id))
      ) {
        throw new UnprocessableEntityException({
          code: 'APPROVAL_NOT_REQUIRED',
          message: 'This voucher type needs no approval: post it directly.',
        });
      }

      const lines = await this.vouchersRepository.findLines(trx, voucher.id);

      if (lines.length === 0) {
        throw new UnprocessableEntityException({
          code: 'VOUCHER_HAS_NO_LINES',
          message: 'Add at least one line before submitting.',
        });
      }

      await this.vouchersRepository.updateVoucher(trx, voucher.id, {
        status: 'pending_approval',
        submitted_at: new Date(),
        submitted_by: actorUserId,
      });

      await this.notifyApprovers(
        trx,
        { ...voucher, submitted_by: actorUserId },
        type,
        actorUserId,
      );
    });

    return this.getDetail(id);
  }

  /*
   * APR — the click is the signature. Not the last level → the next
   * level is told; the last level → the voucher is posted now, by the
   * last approver.
   */
  async approveVoucher(
    id: string,
    actor: ApprovalActor,
    note: string | null,
  ): Promise<InventoryVoucherDetail> {
    await this.vouchersRepository.transaction(async (trx) => {
      const voucher = await this.lockInStatus(trx, id, ['pending_approval']);
      const type = await this.voucherTypesService.getType(
        voucher.voucher_type_id,
      );

      const result = await this.approvals.sign(
        trx,
        this.approvalDocument(voucher),
        actor,
        'approved',
        note,
        { forbidSelfInPermissionMode: false },
      );

      if (!result.is_final) {
        await this.notifyApprovers(trx, voucher, type, actor.userId);
        return;
      }

      if (!type.is_active) {
        throw this.typeInactive();
      }

      await this.postInTrx(
        trx,
        voucher,
        type,
        actor.userId,
        this.documentScope(voucher.branch_id),
        actor.assignments,
      );
    });

    return this.getDetail(id);
  }

  /*
   * APR — back to draft with the reason (a new round starts on the
   * next submit); the creator is told.
   */
  async rejectVoucher(
    id: string,
    actor: ApprovalActor,
    reason: string,
  ): Promise<InventoryVoucherDetail> {
    await this.vouchersRepository.transaction(async (trx) => {
      const voucher = await this.lockInStatus(trx, id, ['pending_approval']);

      await this.approvals.sign(
        trx,
        this.approvalDocument(voucher),
        actor,
        'rejected',
        reason,
        { forbidSelfInPermissionMode: false },
      );

      await this.vouchersRepository.updateVoucher(trx, voucher.id, {
        status: 'draft',
        rejected_at: new Date(),
        rejected_by: actor.userId,
        rejection_reason: reason.trim(),
        submitted_at: null,
        submitted_by: null,
      });

      const entity = {
        kind: 'inventory_voucher',
        id: voucher.id,
        label: voucher.voucher_number,
      };

      await this.notifications.resolve(trx, entity);
      await this.notifications.notify(trx, {
        type: 'inventory.voucher_rejected',
        params: {
          voucher_number: voucher.voucher_number,
          reason: reason.trim(),
        },
        entity,
        branchId: voucher.branch_id,
        actorUserId: actor.userId,
        recipients: {
          userIds: [voucher.created_by, voucher.submitted_by],
        },
      });
    });

    return this.getDetail(id);
  }

  /*
   * Every line to stock + accounting, inside the caller's transaction.
   */
  private async postInTrx(
    trx: Knex.Transaction,
    voucher: InventoryVoucher,
    type: VoucherType,
    actorUserId: string,
    scope: DataScope,
    assignments: AuthorizationAssignment[],
  ): Promise<void> {
    const lines = await this.vouchersRepository.findLines(trx, voucher.id);

    for (const line of lines) {
      const movementDto = this.toMovementDto(voucher, type, line);
      let rows: StockMovement[];

      try {
        rows = await this.stockMovementsService.postDocumentMovement(
          trx,
          movementDto,
          actorUserId,
          scope,
          assignments,
        );
      } catch (error) {
        throw this.withLineNo(error, line.line_no);
      }

      await this.assertReservationsRespected(
        trx,
        voucher,
        type,
        line,
        rows,
        assignments,
      );

      const totalCost = rows
        .reduce((sum, row) => sum.plus(row.total_cost ?? 0), new Decimal(0))
        .abs();

      await this.vouchersRepository.updateLine(trx, line.id, {
        movement_group_id: rows[0]?.movement_group_id ?? null,
        total_cost: totalCost.toFixed(4),
      });
    }

    await this.vouchersRepository.updateVoucher(trx, voucher.id, {
      status: 'posted',
      posted_at: new Date(),
      posted_by: actorUserId,
    });

    await this.notifications.resolve(trx, {
      kind: 'inventory_voucher',
      id: voucher.id,
    });
  }

  /*
   * P2 — an issue may not eat into stock that is reserved (active
   * reservations + open transfer reservations): after the movement the
   * on-hand quantity of the warehouse must still cover them. The check runs
   * inside the posting transaction, so a failure rolls the voucher back.
   * Users with `inv.reservation.override` may issue reserved stock.
   */
  private async assertReservationsRespected(
    trx: Knex.Transaction,
    voucher: InventoryVoucher,
    type: VoucherType,
    line: InventoryVoucherLine,
    rows: StockMovement[],
    assignments: AuthorizationAssignment[],
  ): Promise<void> {
    if (type.direction !== 'out') return;

    const issued = rows.reduce(
      (sum, row) =>
        new Decimal(row.qty_signed).lt(0)
          ? sum.plus(new Decimal(row.qty_signed).abs())
          : sum,
      new Decimal(0),
    );

    if (!issued.gt(0)) return;

    const result = await trx.raw<{
      rows: Array<{ on_hand: string | null; reserved: string | null }>;
    }>(
      `SELECT
         COALESCE((SELECT SUM(qty_signed) FROM app.inv_stock_movements
                    WHERE warehouse_id = ? AND item_id = ?), 0)::text AS on_hand,
         (COALESCE((SELECT SUM(qty - consumed_qty - released_qty)
                      FROM app.inv_stock_reservations
                     WHERE warehouse_id = ? AND item_id = ? AND status = 'active'
                       AND (expires_at IS NULL OR expires_at > now())), 0)
          + COALESCE((SELECT SUM(l.reserved_qty)
                        FROM app.trf_transfer_lines l
                        JOIN app.trf_transfers t ON t.id = l.transfer_id
                       WHERE t.source_warehouse_id = ? AND l.item_id = ?
                         AND t.status IN ('pending_approval', 'approved')), 0))::text AS reserved`,
      [
        voucher.warehouse_id,
        line.item_id,
        voucher.warehouse_id,
        line.item_id,
        voucher.warehouse_id,
        line.item_id,
      ],
    );
    const onHand = new Decimal(result.rows[0]?.on_hand ?? 0);
    const reserved = new Decimal(result.rows[0]?.reserved ?? 0);

    if (reserved.lte(0) || onHand.gte(reserved)) return;

    if (
      hasPermissionForBranch(
        assignments,
        'inv.reservation.override',
        voucher.branch_id,
      )
    ) {
      return;
    }

    throw new ConflictException({
      code: 'INSUFFICIENT_AVAILABLE_STOCK',
      message:
        'The quantity is reserved for other documents; only the available quantity can be issued (inv.reservation.override allows more).',
      line_no: line.line_no,
      available_qty: Decimal.max(
        onHand.plus(issued).minus(reserved),
        0,
      ).toFixed(4),
      requested_qty: issued.toFixed(4),
      on_hand_qty: onHand.plus(issued).toFixed(4),
      reserved_qty: reserved.toFixed(4),
    });
  }

  /*
   * APR — the users who can sign the level now waiting (or, without a
   * policy, whoever can post).
   */
  private async notifyApprovers(
    trx: Knex.Transaction,
    voucher: InventoryVoucher,
    type: VoucherType,
    actorUserId: string,
  ): Promise<void> {
    const doc = this.approvalDocument(voucher);
    const userIds = await this.approvals.currentApprovers(trx, doc);
    const entity = {
      kind: 'inventory_voucher',
      id: voucher.id,
      label: voucher.voucher_number,
    };

    await this.notifications.resolve(trx, entity, [
      'inventory.voucher_pending',
    ]);

    await this.notifications.notify(trx, {
      type: 'inventory.voucher_pending',
      params: {
        voucher_number: voucher.voucher_number,
        direction: type.direction,
        voucher_type_name: type.name,
        warehouse_name: await this.notifications.warehouseName(
          trx,
          voucher.warehouse_id,
        ),
      },
      entity,
      branchId: voucher.branch_id,
      actorUserId,
      recipients: userIds
        ? { userIds }
        : {
            permissions: [
              { code: 'inv.voucher.post', branchId: voucher.branch_id },
            ],
          },
      groupKey: `inventory.voucher_pending:${voucher.branch_id ?? '-'}`,
    });
  }

  private approvalDocument(voucher: InventoryVoucher): ApprovalDocument {
    return {
      type: 'inv_voucher',
      id: voucher.id,
      number: voucher.voucher_number,
      branchId: voucher.branch_id,
      voucherTypeId: voucher.voucher_type_id,
      requesterIds: [voucher.created_by, voucher.submitted_by],
    };
  }

  /*
   * The approver is authorised by the policy, so the posting runs in
   * the document's own branch.
   */
  private documentScope(branchId: string | null): DataScope {
    return branchId
      ? { all_branches: false, branch_ids: [branchId], excluded_branch_ids: [] }
      : { all_branches: true, branch_ids: [], excluded_branch_ids: [] };
  }

  async cancelVoucher(
    id: string,
    reason: string,
    actorUserId: string,
    scope: DataScope,
  ): Promise<InventoryVoucherDetail> {
    await this.getScopedVoucher(id, scope);

    await this.vouchersRepository.transaction(async (trx) => {
      const voucher = await this.lockInStatus(trx, id, [
        'draft',
        'pending_approval',
      ]);

      await this.vouchersRepository.updateVoucher(trx, voucher.id, {
        status: 'cancelled',
        cancelled_at: new Date(),
        cancelled_by: actorUserId,
        cancel_reason: reason.trim(),
      });

      await this.notifications.resolve(trx, {
        kind: 'inventory_voucher',
        id: voucher.id,
      });
    });

    return this.getDetail(id);
  }

  /*
   * Every movement of the voucher is reversed (same cost, entries
   * reversed); a received batch must still be in stock.
   */
  async reverseVoucher(
    id: string,
    reason: string,
    actorUserId: string,
    scope: DataScope,
  ): Promise<InventoryVoucherDetail> {
    await this.getScopedVoucher(id, scope);

    await this.vouchersRepository.transaction(async (trx) => {
      const voucher = await this.lockInStatus(trx, id, ['posted']);
      const lines = await this.vouchersRepository.findLines(trx, voucher.id);
      const text = `Reversal of ${voucher.voucher_number} — ${reason.trim()}`;

      for (const line of [...lines].reverse()) {
        if (!line.movement_group_id) {
          continue;
        }

        const movementIds = await this.vouchersRepository.findMovementIds(
          trx,
          line.movement_group_id,
        );

        for (const movementId of movementIds) {
          try {
            await this.stockMovementsService.postInternalReversal(
              trx,
              movementId,
              text.slice(0, 500),
              actorUserId,
            );
          } catch (error) {
            throw this.withLineNo(error, line.line_no);
          }
        }
      }

      await this.vouchersRepository.updateVoucher(trx, voucher.id, {
        status: 'reversed',
        reversed_at: new Date(),
        reversed_by: actorUserId,
        reverse_reason: reason.trim(),
      });
    });

    return this.getDetail(id);
  }

  private toMovementDto(
    voucher: InventoryVoucher,
    type: VoucherType,
    line: InventoryVoucherLine,
  ): CreateStockMovementDto {
    const isIn = type.direction === 'in';
    const effect = type.base_effect;

    const movementType: CreatableStockMovementType =
      effect === 'purchase' || effect === 'opening' ? 'receive' : effect;

    const qty = new Decimal(line.qty);
    const signedQty =
      movementType === 'adjustment' && !isIn ? qty.negated() : qty;

    const reason = `${voucher.voucher_number}${line.notes ? ` — ${line.notes}` : ''}`;

    return {
      item_id: line.item_id,
      warehouse_id: voucher.warehouse_id,
      movement_type: movementType,
      qty: signedQty.toNumber(),
      uom_id: line.uom_id,
      location_id: line.location_id ?? undefined,
      batch_id: line.batch_id ?? undefined,
      batch_no: isIn ? (line.batch_no ?? undefined) : undefined,
      expiry_date: isIn ? toDateString(line.expiry_date) : undefined,
      unit_cost:
        isIn && line.unit_cost !== null ? Number(line.unit_cost) : undefined,
      supplier_id:
        effect === 'purchase' ? (voucher.supplier_id ?? undefined) : undefined,
      reason: reason.slice(0, 500),
      source_type: SOURCE_TYPE,
      source_ref_id: line.id,
    };
  }

  private async prepareLines(
    lines: VoucherLineDto[],
    type: VoucherType,
    warehouseId: string,
  ): Promise<Record<string, unknown>[]> {
    const prepared: Record<string, unknown>[] = [];

    for (const [index, line] of lines.entries()) {
      const lineNo = index + 1;
      const fail = (code: string, message: string): never => {
        throw new UnprocessableEntityException({
          code,
          message,
          line_no: lineNo,
        });
      };

      if (!(line.qty > 0)) {
        fail('INVALID_QTY', 'qty must be greater than zero.');
      }

      const item = await this.vouchersRepository.findItem(line.item_id);

      if (!item || item.status !== 'active') {
        fail('ITEM_NOT_FOUND_OR_INACTIVE', 'Item not found or inactive.');
      }

      if (line.location_id) {
        const location = await this.vouchersRepository.findLocation(
          line.location_id,
        );

        if (!location || location.warehouse_id !== warehouseId) {
          fail(
            'LOCATION_NOT_IN_WAREHOUSE',
            'This shelf does not belong to the warehouse.',
          );
        }
      }

      if (line.batch_id) {
        const batch = await this.vouchersRepository.findBatch(line.batch_id);

        if (!batch || batch.item_id !== line.item_id) {
          fail('BATCH_NOT_FOUND', 'Batch not found for this item.');
        }
      }

      const isIn = type.direction === 'in';
      const newBatch =
        type.base_effect === 'purchase' || type.base_effect === 'opening';

      if (!isIn) {
        if (line.batch_no || line.expiry_date || line.unit_cost !== undefined) {
          fail(
            'LINE_FIELD_NOT_ALLOWED',
            'batch_no, expiry_date and unit_cost are for in vouchers only.',
          );
        }
      } else if (newBatch) {
        if (line.batch_id) {
          fail(
            'LINE_FIELD_NOT_ALLOWED',
            'A purchase / opening line creates a new batch: send batch_no + expiry_date, not batch_id.',
          );
        }

        if (!line.batch_no || !line.expiry_date) {
          fail('BATCH_INFO_REQUIRED', 'batch_no and expiry_date are required.');
        }

        if (line.unit_cost === undefined || line.unit_cost <= 0) {
          fail(
            'UNIT_COST_REQUIRED',
            'unit_cost greater than zero is required.',
          );
        }
      } else if (!line.batch_id && !(line.batch_no && line.expiry_date)) {
        fail(
          'BATCH_INFO_REQUIRED',
          'An in-adjustment line needs batch_id (existing batch) or batch_no + expiry_date (new batch).',
        );
      }

      prepared.push({
        item_id: line.item_id,
        qty: new Decimal(line.qty).toFixed(4),
        uom_id: line.uom_id,
        location_id: line.location_id ?? null,
        batch_id: line.batch_id ?? null,
        batch_no: isIn ? (line.batch_no?.trim() ?? null) : null,
        expiry_date: isIn ? (line.expiry_date ?? null) : null,
        unit_cost:
          isIn && line.unit_cost !== undefined
            ? new Decimal(line.unit_cost).toFixed(4)
            : null,
        notes: line.notes?.trim() || null,
      });
    }

    return prepared;
  }

  private lineToDto(line: InventoryVoucherLine): VoucherLineDto {
    return {
      item_id: line.item_id,
      qty: Number(line.qty),
      uom_id: line.uom_id,
      location_id: line.location_id ?? undefined,
      batch_id: line.batch_id ?? undefined,
      batch_no: line.batch_no ?? undefined,
      expiry_date: toDateString(line.expiry_date),
      unit_cost: line.unit_cost !== null ? Number(line.unit_cost) : undefined,
      notes: line.notes ?? undefined,
    };
  }

  private async assertSupplier(
    type: VoucherType,
    supplierId: string | null,
    warehouseId: string,
  ): Promise<void> {
    if (type.base_effect === 'purchase') {
      if (!supplierId) {
        throw new UnprocessableEntityException({
          code: 'SUPPLIER_REQUIRED',
          message: 'A purchase voucher needs supplier_id.',
        });
      }

      const supplier = await this.vouchersRepository.findSupplier(supplierId);

      if (!supplier) {
        throw new NotFoundException({
          code: 'SUPPLIER_NOT_FOUND',
          message: 'Supplier not found.',
        });
      }

      /*
       * Pending_Changes D7 — the warehouse needs a supply link from
       * this supplier (or "any supplier").
       */
      await this.supplyLinks.assertSupplierLink(supplierId, warehouseId);

      return;
    }

    if (supplierId) {
      throw new UnprocessableEntityException({
        code: 'SUPPLIER_NOT_ALLOWED',
        message: 'supplier_id is only for purchase vouchers.',
      });
    }
  }

  private async getActiveType(id: string): Promise<VoucherType> {
    const type = await this.voucherTypesService.getType(id);

    if (!type.is_active) {
      throw this.typeInactive();
    }

    return type;
  }

  private async getWarehouse(
    id: string,
    scope: DataScope,
  ): Promise<VoucherWarehouseRow> {
    const warehouse = await this.vouchersRepository.findWarehouse(id);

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

  private async getScopedVoucher(
    id: string,
    scope: DataScope,
  ): Promise<InventoryVoucher> {
    const voucher = await this.vouchersRepository.findById(id);

    if (!voucher) {
      throw this.voucherNotFound();
    }

    assertBranchInScope(scope, voucher.branch_id);

    return voucher;
  }

  private async lockInStatus(
    trx: Knex.Transaction,
    id: string,
    allowed: VoucherStatus[],
  ): Promise<InventoryVoucher> {
    const voucher = await this.vouchersRepository.lockById(trx, id);

    if (!voucher) {
      throw this.voucherNotFound();
    }

    if (!allowed.includes(voucher.status)) {
      throw new ConflictException({
        code: 'INVALID_VOUCHER_STATUS',
        message: `Not allowed while the voucher is ${voucher.status}.`,
        status: voucher.status,
        allowed_statuses: allowed,
      });
    }

    return voucher;
  }

  private async getDetail(id: string): Promise<InventoryVoucherDetail> {
    const [view, lines] = await Promise.all([
      this.vouchersRepository.findViewById(id),
      this.vouchersRepository.findLineViews(id),
    ]);

    if (!view) {
      throw this.voucherNotFound();
    }

    const entries = await this.vouchersRepository.findEntriesForGroups(
      lines
        .map((line) => line.movement_group_id)
        .filter((groupId): groupId is string => groupId !== null),
    );
    const entryByGroup = new Map(
      entries.map((entry) => [
        entry.source_event_id,
        { id: entry.id, entry_number: entry.entry_number },
      ]),
    );

    const approval = await this.approvals.describe(
      this.vouchersRepository.db,
      this.approvalDocument(view),
      view.status === 'pending_approval',
    );

    return {
      ...view,
      approval,
      lines: lines.map((line) => ({
        ...line,
        journal_entry: line.movement_group_id
          ? (entryByGroup.get(line.movement_group_id) ?? null)
          : null,
      })),
    };
  }

  /*
   * Errors of a line keep their code and get the line number.
   */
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

  private typeInactive(): UnprocessableEntityException {
    return new UnprocessableEntityException({
      code: 'VOUCHER_TYPE_INACTIVE',
      message: 'This voucher type is inactive.',
    });
  }

  private voucherNotFound(): NotFoundException {
    return new NotFoundException({
      code: 'VOUCHER_NOT_FOUND',
      message: 'Voucher not found.',
    });
  }
}
