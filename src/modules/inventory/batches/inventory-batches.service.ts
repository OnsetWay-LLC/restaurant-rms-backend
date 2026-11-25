import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';

import Decimal from 'decimal.js';

import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';

import {
  computeBatchStatus,
  daysBetween,
  fetchNearExpiryDays,
  fetchRestaurantToday,
} from './batch-status';

import type { ListBatchesQueryDto } from './dto/list-batches-query.dto';

import { InventoryBatchesRepository } from './inventory-batches.repository';

import type {
  BatchDetail,
  BatchListResult,
  InventoryBatch,
} from './inventory-batches.types';
import { receiveKindOf } from '../stock-movements/stock-movements.repository';

@Injectable()
export class InventoryBatchesService {
  constructor(
    private readonly inventoryBatchesRepository: InventoryBatchesRepository,
  ) {}

  /*
   * FR-INV-003 — GET /inventory/batches
   */
  async getBatches(
    query: ListBatchesQueryDto,
    scope: DataScope,
  ): Promise<BatchListResult> {
    if (query.branch_id) {
      assertBranchInScope(scope, query.branch_id);
    }

    const knex = this.inventoryBatchesRepository.getConnection();

    const [today, nearExpiryDays] = await Promise.all([
      fetchRestaurantToday(knex),
      fetchNearExpiryDays(knex),
    ]);

    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    const filters = {
      item_id: query.item_id,
      warehouse_id: query.warehouse_id,
      branch_id: query.branch_id,
      status: query.status,
      expiring_within_days: query.expiring_within_days,
      include_depleted: query.include_depleted ?? false,
      scope,
      today,
      near_expiry_days: nearExpiryDays,
      limit,
      offset: (page - 1) * limit,
    };

    const [items, total] = await Promise.all([
      this.inventoryBatchesRepository.findPage(filters),
      this.inventoryBatchesRepository.count(filters),
    ]);

    return {
      items,
      total,
      page,
      limit,
      today,
      near_expiry_alert_days: nearExpiryDays,
    };
  }

  /*
   * GET /inventory/batches/:id — quantities only for the warehouses
   * inside the user's branches.
   */
  async getBatch(id: string, scope: DataScope): Promise<BatchDetail> {
    const batch = await this.getVisibleBatch(id, scope);

    const knex = this.inventoryBatchesRepository.getConnection();

    const [item, warehouses, today, nearExpiryDays, receive] =
      await Promise.all([
        this.inventoryBatchesRepository.findItemInfo(batch.item_id),
        this.inventoryBatchesRepository.findWarehouseBalances(id, scope),
        fetchRestaurantToday(knex),
        fetchNearExpiryDays(knex),
        this.inventoryBatchesRepository.findReceiveInfo(id),
      ]);

    const qtyOnHand = warehouses
      .reduce((sum, row) => sum.plus(row.qty_on_hand), new Decimal(0))
      .toFixed(4);

    return {
      ...batch,
      sku: item?.sku ?? '',
      item_name: item?.item_name ?? '',
      base_uom_id: item?.base_uom_id ?? '',
      qty_on_hand: qtyOnHand,
      days_to_expiry: daysBetween(today, batch.expiry_date),
      status: computeBatchStatus({
        is_blocked: batch.is_blocked,
        qty_on_hand: qtyOnHand,
        expiry_date: batch.expiry_date,
        today,
        near_expiry_days: nearExpiryDays,
      }),
      warehouses,
      receive_kind: receive
        ? receiveKindOf(
            receive.movement_type,
            receive.supplier_id,
            receive.qty_signed,
          )
        : null,
      supplier_id: receive?.supplier_id ?? null,
      supplier_name: receive?.supplier_name ?? null,
    };
  }

  /*
   * BR-INV-05 — manual "blocked" status: excluded from FEFO and from
   * any issue until unblocked.
   */
  async blockBatch(
    id: string,
    reason: string,
    actorUserId: string,
    scope: DataScope,
  ): Promise<BatchDetail> {
    const batch = await this.getVisibleBatch(id, scope);

    if (batch.is_blocked) {
      throw new ConflictException({
        code: 'BATCH_ALREADY_BLOCKED',
        message: 'Batch is already blocked.',
      });
    }

    await this.inventoryBatchesRepository.setBlocked(
      id,
      true,
      reason.trim(),
      actorUserId,
    );

    return this.getBatch(id, scope);
  }

  async unblockBatch(
    id: string,
    actorUserId: string,
    scope: DataScope,
  ): Promise<BatchDetail> {
    const batch = await this.getVisibleBatch(id, scope);

    if (!batch.is_blocked) {
      throw new ConflictException({
        code: 'BATCH_NOT_BLOCKED',
        message: 'Batch is not blocked.',
      });
    }

    await this.inventoryBatchesRepository.setBlocked(
      id,
      false,
      null,
      actorUserId,
    );

    return this.getBatch(id, scope);
  }

  /*
   * A branch-scoped user only sees batches that moved through one of
   * their branches' warehouses.
   */
  private async getVisibleBatch(
    id: string,
    scope: DataScope,
  ): Promise<InventoryBatch> {
    const batch = await this.inventoryBatchesRepository.findById(id);

    if (!batch) {
      throw this.batchNotFound();
    }

    if (!scope.all_branches) {
      const visible =
        await this.inventoryBatchesRepository.findWarehouseBalances(id, scope);

      if (visible.length === 0) {
        throw this.batchNotFound();
      }
    }

    return batch;
  }

  private batchNotFound(): NotFoundException {
    return new NotFoundException({
      code: 'BATCH_NOT_FOUND',
      message: 'Batch was not found.',
    });
  }
}
