import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';

import { WAREHOUSE_FROZEN_RECIPIENTS } from '../../notifications/notification-types';
import { ApprovalsService } from '../../approvals/approvals.service';
import type {
  ApprovalActor,
  ApprovalDocument,
} from '../../approvals/approvals.types';
import { NotificationsService } from '../../notifications/notifications.service';
import { StockMovementsService } from '../stock-movements/stock-movements.service';

import type { AddCountLineDto } from './dto/add-count-line.dto';
import type { BulkUpdateCountLinesDto } from './dto/bulk-update-count-lines.dto';
import type { CancelStockCountDto } from './dto/cancel-stock-count.dto';
import type { CreateStockCountDto } from './dto/create-stock-count.dto';
import type { ListStockCountsQueryDto } from './dto/list-stock-counts-query.dto';

import { StockCountsRepository } from './stock-counts.repository';

import type {
  CountWarehouseRow,
  ExpectedRow,
  StockCount,
  StockCountDetail,
  StockCountLine,
  StockCountListResult,
} from './stock-counts.types';

const SOURCE_TYPE = 'stock_count';

function hasPostgresCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === code
  );
}

function hasConstraint(error: unknown, name: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'constraint' in error &&
    error.constraint === name
  );
}

function lineKey(
  itemId: string,
  locationId: string | null,
  batchId: string | null,
): string {
  return `${itemId}|${locationId ?? '-'}|${batchId ?? '-'}`;
}

/*
 * FR-INV-007 / BR-INV-11 — stock counts.
 *
 * open → (record counted quantities) → approve → posted
 *      → cancel → cancelled
 *
 * Approve posts one adjustment per line with a variance (exact shelf +
 * batch), costed and journalised like any other adjustment
 * (inventory_adjustment), in one transaction with the count.
 */
@Injectable()
export class StockCountsService {
  constructor(
    private readonly stockCountsRepository: StockCountsRepository,
    private readonly stockMovementsService: StockMovementsService,
    private readonly notifications: NotificationsService,
    private readonly approvals: ApprovalsService,
  ) {}

  async createCount(
    dto: CreateStockCountDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<StockCountDetail> {
    const warehouse = await this.getWarehouse(dto.warehouse_id, scope);

    if (dto.count_type === 'full') {
      if (dto.location_id || dto.item_ids) {
        throw new UnprocessableEntityException({
          code: 'INVALID_COUNT_SCOPE',
          message:
            'A full count covers the whole warehouse (no location_id / item_ids).',
        });
      }
    } else if (!dto.location_id && !dto.item_ids) {
      throw new UnprocessableEntityException({
        code: 'INVALID_COUNT_SCOPE',
        message: 'A spot count needs location_id and/or item_ids.',
      });
    }

    if (dto.location_id) {
      const location = await this.stockCountsRepository.findLocation(
        dto.location_id,
      );

      if (!location || location.warehouse_id !== warehouse.id) {
        throw this.locationNotInWarehouse();
      }
    }

    try {
      const countId = await this.stockCountsRepository.transaction(
        async (trx) => {
          const locked = await this.stockCountsRepository.lockWarehouse(
            trx,
            warehouse.id,
          );

          if (!locked) {
            throw this.warehouseNotFound();
          }

          if (
            await this.stockCountsRepository.findOpenByWarehouse(
              trx,
              warehouse.id,
            )
          ) {
            throw this.countAlreadyOpen();
          }

          if (dto.item_ids) {
            const found = await this.stockCountsRepository.countExistingItems(
              trx,
              dto.item_ids,
            );

            if (found !== dto.item_ids.length) {
              throw new NotFoundException({
                code: 'ITEM_NOT_FOUND',
                message: 'One or more items were not found.',
              });
            }
          }

          const expected = await this.stockCountsRepository.findExpected(trx, {
            warehouse_id: warehouse.id,
            location_id: dto.location_id,
            item_ids: dto.item_ids,
          });

          /*
           * FR-WHS-012 — a full count freezes the warehouse (unless it
           * is already frozen manually; then it stays as it is).
           */
          const freeze =
            dto.count_type === 'full' && locked.status !== 'frozen';

          const countNumber = await this.stockCountsRepository.nextNumber(trx);

          const count = await this.stockCountsRepository.insertCount(trx, {
            count_number: countNumber,
            warehouse_id: warehouse.id,
            branch_id: warehouse.branch_id,
            count_type: dto.count_type,
            location_id: dto.location_id ?? null,
            status: 'open',
            froze_warehouse: freeze,
            notes: dto.notes?.trim() ?? null,
            created_by: actorUserId,
          });

          await this.stockCountsRepository.insertLines(
            trx,
            expected.map((row) => ({
              count_id: count.id,
              item_id: row.item_id,
              location_id: row.location_id,
              batch_id: row.batch_id,
              expected_qty: row.qty,
            })),
          );

          if (freeze) {
            await this.stockCountsRepository.freezeWarehouse(
              trx,
              warehouse.id,
              `Stock count ${countNumber}`,
              actorUserId,
            );

            await this.notifications.notify(trx, {
              type: 'inventory.warehouse_frozen',
              params: {
                warehouse_name: warehouse.name,
                warehouse_code: warehouse.code,
                source: 'stock_count',
                reason: countNumber,
              },
              entity: {
                kind: 'warehouse',
                id: warehouse.id,
                label: warehouse.name,
              },
              branchId: warehouse.branch_id,
              actorUserId,
              recipients: {
                permissions: WAREHOUSE_FROZEN_RECIPIENTS.map((code) => ({
                  code,
                  branchId: warehouse.branch_id,
                })),
              },
            });
          }

          return count.id;
        },
      );

      return this.getDetail(countId);
    } catch (error) {
      if (
        hasPostgresCode(error, '23505') &&
        hasConstraint(error, 'uq_inv_stock_counts_open')
      ) {
        throw this.countAlreadyOpen();
      }

      throw error;
    }
  }

  async listCounts(
    query: ListStockCountsQueryDto,
    scope: DataScope,
  ): Promise<StockCountListResult> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    const filters = {
      warehouse_id: query.warehouse_id,
      status: query.status,
      count_type: query.count_type,
      limit,
      offset: (page - 1) * limit,
    };

    const [items, total] = await Promise.all([
      this.stockCountsRepository.findMany(filters, scope),
      this.stockCountsRepository.count(filters, scope),
    ]);

    return { items, total, page, limit };
  }

  async getCount(id: string, scope: DataScope): Promise<StockCountDetail> {
    await this.getScopedCount(id, scope);

    return this.getDetail(id);
  }

  /*
   * FR-INV-007 — PATCH /inventory/stock-counts/:id/lines/:lineId.
   */
  async updateLine(
    id: string,
    lineId: string,
    countedQty: number,
    actorUserId: string,
    scope: DataScope,
  ): Promise<StockCountDetail> {
    return this.updateLines(
      id,
      [{ line_id: lineId, counted_qty: countedQty }],
      actorUserId,
      scope,
    );
  }

  async bulkUpdateLines(
    id: string,
    dto: BulkUpdateCountLinesDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<StockCountDetail> {
    return this.updateLines(id, dto.lines, actorUserId, scope);
  }

  /*
   * Stock found on a shelf that the books do not show (expected 0).
   */
  async addLine(
    id: string,
    dto: AddCountLineDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<StockCountDetail> {
    await this.getScopedCount(id, scope);

    const counted = this.parseCounted(dto.counted_qty);

    try {
      await this.stockCountsRepository.transaction(async (trx) => {
        const count = await this.lockOpenCount(trx, id);

        if (count.location_id && count.location_id !== dto.location_id) {
          throw new UnprocessableEntityException({
            code: 'INVALID_COUNT_SCOPE',
            message: 'This spot count is limited to another shelf.',
          });
        }

        const item = await this.stockCountsRepository.findItem(
          dto.item_id,
          trx,
        );

        if (!item || item.status !== 'active') {
          throw new UnprocessableEntityException({
            code: 'ITEM_NOT_FOUND_OR_INACTIVE',
            message: 'Item not found or inactive.',
          });
        }

        const location = await this.stockCountsRepository.findLocation(
          dto.location_id,
          trx,
        );

        if (!location || location.warehouse_id !== count.warehouse_id) {
          throw this.locationNotInWarehouse();
        }

        if (!location.is_active) {
          throw new UnprocessableEntityException({
            code: 'LOCATION_INACTIVE',
            message: 'This shelf is inactive.',
          });
        }

        if (dto.batch_id) {
          const batch = await this.stockCountsRepository.findBatch(
            dto.batch_id,
            trx,
          );

          if (!batch || batch.item_id !== dto.item_id) {
            throw new NotFoundException({
              code: 'BATCH_NOT_FOUND',
              message: 'Batch not found for this item.',
            });
          }
        }

        await this.stockCountsRepository.insertLine(trx, {
          count_id: count.id,
          item_id: dto.item_id,
          location_id: dto.location_id,
          batch_id: dto.batch_id ?? null,
          expected_qty: '0',
          counted_qty: counted.toFixed(4),
          variance_qty: counted.toFixed(4),
          counted_at: new Date(),
          counted_by: actorUserId,
        });

        await this.notifyIfReady(trx, count, actorUserId);
      });
    } catch (error) {
      if (
        hasPostgresCode(error, '23505') &&
        hasConstraint(error, 'uq_inv_stock_count_lines_key')
      ) {
        throw new ConflictException({
          code: 'COUNT_LINE_DUPLICATE',
          message:
            'This item / shelf / batch is already a line of the count. Update that line.',
        });
      }

      throw error;
    }

    return this.getDetail(id);
  }

  /*
   * APR — open → pending_approval when the owner's policy needs
   * approval for counts; every line must be counted.
   */
  async submitCount(
    id: string,
    actorUserId: string,
    scope: DataScope,
  ): Promise<StockCountDetail> {
    await this.getScopedCount(id, scope);

    await this.stockCountsRepository.transaction(async (trx) => {
      const count = await this.lockOpenCount(trx, id);

      if (!(await this.approvals.requiresApproval(trx, 'inv_stock_count'))) {
        throw new UnprocessableEntityException({
          code: 'APPROVAL_NOT_REQUIRED',
          message: 'Stock counts need no approval levels: approve it directly.',
        });
      }

      const lines = await this.stockCountsRepository.findLines(trx, count.id);

      this.assertAllCounted(lines);

      await this.stockCountsRepository.updateCount(trx, count.id, {
        status: 'pending_approval',
        submitted_at: new Date(),
        submitted_by: actorUserId,
      });

      await this.notifyApprovers(
        trx,
        { ...count, submitted_by: actorUserId },
        actorUserId,
      );
    });

    return this.getDetail(id);
  }

  /*
   * FR-INV-007 / BR-INV-11 + APR — the click is the signature.
   * Policy: pending count, every level in order; the last level posts
   * the variances. No policy: an open count is approved and posted by
   * inv.count.approve on its branch (signature recorded too).
   */
  async approveCount(
    id: string,
    actor: ApprovalActor,
    note: string | null = null,
  ): Promise<StockCountDetail> {
    await this.stockCountsRepository.transaction(async (trx) => {
      const policy = await this.approvals.requiresApproval(
        trx,
        'inv_stock_count',
      );
      const count = await this.lockCountIn(
        trx,
        id,
        policy ? ['pending_approval'] : ['open', 'pending_approval'],
      );

      if (!policy) {
        const lines = await this.stockCountsRepository.findLines(trx, count.id);

        this.assertAllCounted(lines);
      }

      const result = await this.approvals.sign(
        trx,
        this.approvalDocument(count),
        actor,
        'approved',
        note,
        { forbidSelfInPermissionMode: false },
      );

      if (!result.is_final) {
        await this.notifyApprovers(trx, count, actor.userId);
        return;
      }

      await this.postCount(
        trx,
        count,
        actor.userId,
        this.documentScope(count.branch_id),
      );
    });

    return this.getDetail(id);
  }

  /*
   * APR — back to open (lines editable again) with the reason.
   */
  async rejectCount(
    id: string,
    actor: ApprovalActor,
    reason: string,
  ): Promise<StockCountDetail> {
    await this.stockCountsRepository.transaction(async (trx) => {
      const count = await this.lockCountIn(trx, id, ['pending_approval']);

      await this.approvals.sign(
        trx,
        this.approvalDocument(count),
        actor,
        'rejected',
        reason,
        { forbidSelfInPermissionMode: false },
      );

      await this.stockCountsRepository.updateCount(trx, count.id, {
        status: 'open',
        rejected_at: new Date(),
        rejected_by: actor.userId,
        rejection_reason: reason.trim(),
        submitted_at: null,
        submitted_by: null,
      });

      const entity = {
        kind: 'stock_count',
        id: count.id,
        label: count.count_number,
      };

      await this.notifications.resolve(trx, entity);
      await this.notifications.notify(trx, {
        type: 'inventory.count_rejected',
        params: { count_number: count.count_number, reason: reason.trim() },
        entity,
        branchId: count.branch_id,
        actorUserId: actor.userId,
        recipients: { userIds: [count.created_by, count.submitted_by] },
      });
    });

    return this.getDetail(id);
  }

  /*
   * Post the variances as adjustments (caller's transaction).
   */
  private async postCount(
    trx: Knex.Transaction,
    count: StockCount,
    actorUserId: string,
    scope: DataScope,
  ): Promise<void> {
    const lines = await this.stockCountsRepository.findLines(trx, count.id);

    this.assertAllCounted(lines);

    const itemIds = [...new Set(lines.map((line) => line.item_id))].sort();

    await this.stockCountsRepository.lockItems(trx, itemIds);

    /*
     * Book quantity at approval (SRS: a spot count re-reads it; a
     * full count is frozen so it is unchanged).
     */
    const book = await this.bookQuantities(trx, count, itemIds);

    let totalValue = new Decimal(0);

    for (const line of lines) {
      const expected =
        book.get(lineKey(line.item_id, line.location_id, line.batch_id)) ??
        new Decimal(0);
      const counted = new Decimal(line.counted_qty as string);
      const variance = counted.minus(expected);

      let varianceValue = new Decimal(0);
      let groupId: string | null = null;

      if (!variance.isZero()) {
        const rows = await this.stockMovementsService.postInternalAdjustment(
          trx,
          {
            item_id: line.item_id,
            warehouse_id: count.warehouse_id,
            location_id: line.location_id,
            batch_id: line.batch_id,
            qty_signed: variance.toFixed(4),
            reason: `Stock count ${count.count_number}`,
            source_type: SOURCE_TYPE,
            source_ref_id: count.id,
          },
          actorUserId,
          scope,
        );

        varianceValue = rows.reduce(
          (sum, row) => sum.plus(row.total_cost ?? 0),
          new Decimal(0),
        );
        groupId = rows[0]?.movement_group_id ?? null;
      }

      totalValue = totalValue.plus(varianceValue);

      await this.stockCountsRepository.updateLine(trx, line.id, {
        expected_qty: expected.toFixed(4),
        variance_qty: variance.toFixed(4),
        variance_value: varianceValue.toFixed(4),
        adjustment_group_id: groupId,
      });
    }

    await this.stockCountsRepository.updateCount(trx, count.id, {
      status: 'posted',
      total_variance_value: totalValue.toFixed(4),
      posted_at: new Date(),
      posted_by: actorUserId,
    });

    if (count.froze_warehouse) {
      await this.stockCountsRepository.unfreezeWarehouse(
        trx,
        count.warehouse_id,
      );
    }

    await this.notifications.resolve(trx, {
      kind: 'stock_count',
      id: count.id,
    });
  }

  private assertAllCounted(lines: { counted_qty: string | null }[]): void {
    const notCounted = lines.filter((line) => line.counted_qty === null);

    if (notCounted.length > 0) {
      throw new UnprocessableEntityException({
        code: 'COUNT_LINES_NOT_COUNTED',
        message: 'Every line must be counted before approval.',
        lines_not_counted: notCounted.length,
      });
    }
  }

  private approvalDocument(count: StockCount): ApprovalDocument {
    return {
      type: 'inv_stock_count',
      id: count.id,
      number: count.count_number,
      branchId: count.branch_id,
      requesterIds: [count.created_by, count.submitted_by],
    };
  }

  private documentScope(branchId: string | null): DataScope {
    return branchId
      ? { all_branches: false, branch_ids: [branchId], excluded_branch_ids: [] }
      : { all_branches: true, branch_ids: [], excluded_branch_ids: [] };
  }

  /*
   * APR — the users of the level now waiting.
   */
  private async notifyApprovers(
    trx: Knex.Transaction,
    count: StockCount,
    actorUserId: string,
  ): Promise<void> {
    const userIds = await this.approvals.currentApprovers(
      trx,
      this.approvalDocument(count),
    );
    const entity = {
      kind: 'stock_count',
      id: count.id,
      label: count.count_number,
    };

    await this.notifications.resolve(trx, entity, ['inventory.count_pending']);

    if (!userIds || userIds.length === 0) {
      return;
    }

    await this.notifications.notify(trx, {
      type: 'inventory.count_pending',
      params: {
        count_number: count.count_number,
        count_type: count.count_type,
        warehouse_name: await this.notifications.warehouseName(
          trx,
          count.warehouse_id,
        ),
      },
      entity,
      branchId: count.branch_id,
      actorUserId,
      recipients: { userIds },
      groupKey: `inventory.count_pending:${count.branch_id ?? '-'}`,
    });
  }

  /*
   * ACC — undo a posted count: every adjustment movement of its lines
   * is reversed (and so is its journal entry).
   */
  async reverseCount(
    id: string,
    dto: CancelStockCountDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<StockCountDetail> {
    await this.getScopedCount(id, scope);

    await this.stockCountsRepository.transaction(async (trx) => {
      const count = await this.lockCountIn(trx, id, ['posted']);
      const lines = await this.stockCountsRepository.findLines(trx, count.id);
      const groupIds = [
        ...new Set(
          lines
            .map((line) => line.adjustment_group_id)
            .filter((group): group is string => group !== null),
        ),
      ];
      const movements =
        groupIds.length === 0
          ? []
          : await trx('inv_stock_movements')
              .withSchema('app')
              .whereIn('movement_group_id', groupIds)
              .whereNull('reversed_movement_id')
              .orderBy('server_received_at', 'desc')
              .select<{ id: string }[]>('id');
      const reason = dto.reason.trim();

      for (const movement of movements) {
        await this.stockMovementsService.postInternalReversal(
          trx,
          movement.id,
          `Reverse stock count ${count.count_number}: ${reason}`.slice(0, 500),
          actorUserId,
        );
      }

      await this.stockCountsRepository.updateCount(trx, count.id, {
        status: 'reversed',
        reversed_at: new Date(),
        reversed_by: actorUserId,
        reverse_reason: reason,
      });
    });

    return this.getDetail(id);
  }

  async cancelCount(
    id: string,
    dto: CancelStockCountDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<StockCountDetail> {
    await this.getScopedCount(id, scope);

    await this.stockCountsRepository.transaction(async (trx) => {
      const count = await this.lockCountIn(trx, id, [
        'open',
        'pending_approval',
      ]);

      await this.stockCountsRepository.updateCount(trx, count.id, {
        status: 'cancelled',
        cancelled_at: new Date(),
        cancelled_by: actorUserId,
        cancel_reason: dto.reason.trim(),
      });

      if (count.froze_warehouse) {
        await this.stockCountsRepository.unfreezeWarehouse(
          trx,
          count.warehouse_id,
        );
      }

      await this.notifications.resolve(trx, {
        kind: 'stock_count',
        id: count.id,
      });
    });

    return this.getDetail(id);
  }

  private async updateLines(
    id: string,
    entries: { line_id: string; counted_qty: number }[],
    actorUserId: string,
    scope: DataScope,
  ): Promise<StockCountDetail> {
    await this.getScopedCount(id, scope);

    const parsed = entries.map((entry) => ({
      line_id: entry.line_id,
      counted: this.parseCounted(entry.counted_qty),
    }));

    await this.stockCountsRepository.transaction(async (trx) => {
      const count = await this.lockOpenCount(trx, id);

      const lines = await this.stockCountsRepository.findLines(trx, count.id);
      const byId = new Map<string, StockCountLine>(
        lines.map((line) => [line.id, line]),
      );

      for (const entry of parsed) {
        const line = byId.get(entry.line_id);

        if (!line) {
          throw new NotFoundException({
            code: 'COUNT_LINE_NOT_FOUND',
            message: 'Count line not found.',
            line_id: entry.line_id,
          });
        }

        await this.stockCountsRepository.updateLine(trx, line.id, {
          counted_qty: entry.counted.toFixed(4),
          variance_qty: entry.counted.minus(line.expected_qty).toFixed(4),
          counted_at: new Date(),
          counted_by: actorUserId,
        });
      }

      await this.notifyIfReady(trx, count, actorUserId);
    });

    return this.getDetail(id);
  }

  /*
   * NTF — every line counted → the approvers of the branch are told
   * (once per count; closed on approve / cancel).
   */
  private async notifyIfReady(
    trx: Knex.Transaction,
    count: StockCount,
    actorUserId: string,
  ): Promise<void> {
    /* APR — with a policy the approvers are told on submit */
    if (await this.approvals.requiresApproval(trx, 'inv_stock_count')) {
      return;
    }

    const lines = await this.stockCountsRepository.findLines(trx, count.id);

    if (lines.length === 0 || lines.some((line) => line.counted_qty === null)) {
      return;
    }

    await this.notifications.notify(trx, {
      type: 'inventory.count_pending',
      params: {
        count_number: count.count_number,
        count_type: count.count_type,
        warehouse_name: await this.notifications.warehouseName(
          trx,
          count.warehouse_id,
        ),
        lines_count: lines.length,
      },
      entity: { kind: 'stock_count', id: count.id, label: count.count_number },
      branchId: count.branch_id,
      actorUserId,
      recipients: {
        permissions: [{ code: 'inv.count.approve', branchId: count.branch_id }],
      },
      groupKey: `inventory.count_pending:${count.branch_id ?? '-'}`,
      dedupeKey: `inventory.count_pending:${count.id}`,
    });
  }

  private async bookQuantities(
    trx: Knex.Transaction,
    count: StockCount,
    itemIds: string[],
  ): Promise<Map<string, Decimal>> {
    if (itemIds.length === 0) {
      return new Map();
    }

    const rows: ExpectedRow[] = await this.stockCountsRepository.findExpected(
      trx,
      {
        warehouse_id: count.warehouse_id,
        location_id: count.location_id ?? undefined,
        item_ids: itemIds,
      },
    );

    return new Map(
      rows.map((row) => [
        lineKey(row.item_id, row.location_id, row.batch_id),
        new Decimal(row.qty),
      ]),
    );
  }

  /*
   * FR-INV-007 — 422 INVALID_COUNTED_QTY.
   */
  private parseCounted(value: number): Decimal {
    const counted = new Decimal(value);

    if (counted.isNegative()) {
      throw new UnprocessableEntityException({
        code: 'INVALID_COUNTED_QTY',
        message: 'Counted quantity cannot be negative.',
      });
    }

    return counted;
  }

  private async lockCountIn(
    trx: Knex.Transaction,
    id: string,
    allowed: StockCount['status'][],
  ): Promise<StockCount> {
    const count = await this.stockCountsRepository.lockById(trx, id);

    if (!count) {
      throw this.countNotFound();
    }

    if (!allowed.includes(count.status)) {
      throw new ConflictException({
        code: 'INVALID_COUNT_STATUS',
        message: `Not allowed while the count is ${count.status}.`,
        status: count.status,
        allowed_statuses: allowed,
      });
    }

    return count;
  }

  private async lockOpenCount(
    trx: Knex.Transaction,
    id: string,
  ): Promise<StockCount> {
    const count = await this.stockCountsRepository.lockById(trx, id);

    if (!count) {
      throw this.countNotFound();
    }

    if (count.status !== 'open') {
      throw new ConflictException({
        code: 'COUNT_NOT_OPEN',
        message: `This count is ${count.status}.`,
        status: count.status,
      });
    }

    return count;
  }

  private async getScopedCount(
    id: string,
    scope: DataScope,
  ): Promise<StockCount> {
    const count = await this.stockCountsRepository.findById(id);

    if (!count) {
      throw this.countNotFound();
    }

    assertBranchInScope(scope, count.branch_id);

    return count;
  }

  private async getDetail(id: string): Promise<StockCountDetail> {
    const [view, lines] = await Promise.all([
      this.stockCountsRepository.findViewById(id),
      this.stockCountsRepository.findLineViews(id),
    ]);

    if (!view) {
      throw this.countNotFound();
    }

    const approval = await this.approvals.describe(
      this.stockCountsRepository.db,
      this.approvalDocument(view),
      view.status === 'pending_approval',
    );

    return { ...view, lines, approval };
  }

  private async getWarehouse(
    id: string,
    scope: DataScope,
  ): Promise<CountWarehouseRow> {
    const warehouse = await this.stockCountsRepository.findWarehouse(id);

    if (!warehouse) {
      throw this.warehouseNotFound();
    }

    assertBranchInScope(scope, warehouse.branch_id);

    if (warehouse.is_system) {
      throw new UnprocessableEntityException({
        code: 'SYSTEM_WAREHOUSE_LOCKED',
        message: 'System warehouses are not counted.',
      });
    }

    return warehouse;
  }

  private warehouseNotFound(): NotFoundException {
    return new NotFoundException({
      code: 'WAREHOUSE_NOT_FOUND',
      message: 'Warehouse not found',
    });
  }

  private countNotFound(): NotFoundException {
    return new NotFoundException({
      code: 'COUNT_NOT_FOUND',
      message: 'Stock count not found.',
    });
  }

  private countAlreadyOpen(): ConflictException {
    return new ConflictException({
      code: 'COUNT_ALREADY_OPEN',
      message: 'This warehouse already has an open stock count.',
    });
  }

  private locationNotInWarehouse(): UnprocessableEntityException {
    return new UnprocessableEntityException({
      code: 'LOCATION_NOT_IN_WAREHOUSE',
      message: 'This shelf does not belong to the warehouse.',
    });
  }
}
