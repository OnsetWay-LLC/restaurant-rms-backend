import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import { randomUUID } from 'node:crypto';

import Decimal from 'decimal.js';

import { UomUnitsService } from '../../uom/uom-units.service';

import type { CreateInventoryItemDto } from './dto/create-inventory-item.dto';
import type { ListInventoryItemsQueryDto } from './dto/list-inventory-items-query.dto';
import type { UpdateCostingMethodDto } from './dto/update-costing-method.dto';
import type { UpdateInventoryItemDto } from './dto/update-inventory-item.dto';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { assertOwnerForNegativeStock } from '../settings/negative-stock-guard';
import { InventoryItemsRepository } from './inventory-items.repository';
import type { DeleteOutcome } from '../../../common/database/hard-delete';

import type {
  InventoryItem,
  InventoryItemListResult,
  UpdateInventoryItemRecord,
} from './inventory-items.types';

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === '23505'
  );
}

@Injectable()
export class InventoryItemsService {
  constructor(
    private readonly inventoryItemsRepository: InventoryItemsRepository,
    private readonly uomUnitsService: UomUnitsService,
  ) {}

  /*
   * A10: status=all returns active and archived together.
   */
  private parseListStatus(
    raw: string | undefined,
  ): 'active' | 'archived' | undefined {
    const value = raw ?? 'active';

    if (value === 'all') return undefined;

    if (value !== 'active' && value !== 'archived') {
      throw new UnprocessableEntityException({
        code: 'INVALID_STATUS',
        message: 'status must be active, archived or all.',
      });
    }

    return value;
  }

  async getItems(
    query: ListInventoryItemsQueryDto,
    scope?: DataScope,
  ): Promise<InventoryItemListResult> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    const filters = {
      search: query.search || undefined,
      /*
       * Pending_Changes A2 — archived items are hidden unless asked for.
       */
      status: this.parseListStatus(query.status),
      branch_id: query.branch_id,
      scope,
      limit,
      offset: (page - 1) * limit,
    };

    const [items, total] = await Promise.all([
      this.inventoryItemsRepository.findMany(filters),
      this.inventoryItemsRepository.count(filters),
    ]);

    return { items, total, page, limit };
  }

  /*
   * Read from any scope (1.1): a branch-specific item needs that branch.
   */
  async getVisibleItem(id: string, scope: DataScope): Promise<InventoryItem> {
    const item = await this.getItemById(id);

    assertBranchInScope(scope, item.branch_id);

    return item;
  }

  async getItemById(id: string): Promise<InventoryItem> {
    const item = await this.inventoryItemsRepository.findById(id);

    if (!item) {
      throw new NotFoundException({
        code: 'ITEM_NOT_FOUND',
        message: 'Inventory item was not found.',
      });
    }

    return item;
  }

  async createItem(
    dto: CreateInventoryItemDto,
    user: AuthenticatedUserContext,
  ): Promise<InventoryItem> {
    if (dto.allow_negative_stock === true) {
      assertOwnerForNegativeStock(user);
    }

    const sku = dto.sku.trim().toUpperCase();
    const name = dto.name.trim();

    /*
     * SKU must be unique inside this restaurant DB.
     */
    const existingItem = await this.inventoryItemsRepository.findBySku(sku);

    if (existingItem) {
      throw new ConflictException({
        code: 'ITEM_SKU_DUPLICATE',
        message: 'An inventory item with this SKU already exists.',
      });
    }

    /*
     * Optional branch-specific item.
     */
    if (dto.branch_id !== undefined) {
      const branchExists = await this.inventoryItemsRepository.branchExists(
        dto.branch_id,
      );

      if (!branchExists) {
        throw new NotFoundException({
          code: 'BRANCH_NOT_FOUND',
          message: 'Branch was not found.',
        });
      }
    }

    /*
     * Base UOM must exist.
     */
    const baseUom = await this.uomUnitsService.getUnitById(dto.base_uom_id);

    /*
     * Inactive UOM cannot be assigned
     * as the base unit of a new item.
     */
    if (!baseUom.is_active) {
      throw new UnprocessableEntityException({
        code: 'UOM_INACTIVE',
        message: 'Inactive UOM cannot be used as item base UOM.',
      });
    }

    return this.inventoryItemsRepository.create({
      id: randomUUID(),

      branch_id: dto.branch_id ?? null,

      sku,
      name,

      base_uom_id: baseUom.id,

      /*
       * Project decision: every item is batch-tracked (FR-INV-003).
       */
      requires_batch_tracking: true,

      allow_negative_stock: dto.allow_negative_stock ?? false,

      costing_method: dto.costing_method ?? 'weighted_average',

      accounting_class: dto.accounting_class ?? null,

      moving_avg_cost: 0,

      reorder_level: null,
      reorder_qty: null,
      reorder_uom_id: null,

      status: 'active',
    });
  }

  /*
   * PATCH /inventory/items/:id
   *
   * Editable: sku, name, status (active <-> archived).
   * Archiving is blocked while the item still has stock,
   * because stock movements reject archived items and the
   * remaining qty could never be issued out.
   */
  /*
   * FR-INV-006 / BR-INV-08 — change the costing method. Posted
   * movement costs never change; only future issues use the new
   * method. The moving average is always kept, so no recalculation
   * is needed when switching.
   */
  async updateCostingMethod(
    id: string,
    dto: UpdateCostingMethodDto,
  ): Promise<InventoryItem> {
    const item = await this.getItemById(id);

    if (item.costing_method === dto.costing_method) {
      throw new BadRequestException({
        code: 'NOTHING_TO_UPDATE',
        message: 'The item already uses this costing method.',
      });
    }

    const updated = await this.inventoryItemsRepository.update(id, {
      costing_method: dto.costing_method,
    });

    if (!updated) {
      throw new NotFoundException({
        code: 'ITEM_NOT_FOUND',
        message: 'Inventory item was not found.',
      });
    }

    return updated;
  }

  /*
   * Pending_Changes A — DELETE /inventory/items/:id.
   * No stock left. Never used → deleted; has movements, recipes,
   * counts… → archived (status 'archived').
   */
  async deleteItem(id: string): Promise<DeleteOutcome> {
    const item = await this.getItemById(id);

    if (item.status === 'archived') {
      return { archived: true };
    }

    const qty = await this.inventoryItemsRepository.getTotalStockQty(id);

    if (!new Decimal(qty).isZero()) {
      throw new ConflictException({
        code: 'ITEM_HAS_STOCK',
        message: 'Item cannot be deleted while it still has stock on hand.',
        qty_on_hand: new Decimal(qty).toFixed(4),
      });
    }

    const deleted = await this.inventoryItemsRepository.deleteOrArchive(id);

    return deleted ? { deleted: true } : { archived: true };
  }

  async updateItem(
    id: string,
    dto: UpdateInventoryItemDto,
    user: AuthenticatedUserContext,
  ): Promise<InventoryItem> {
    const item = await this.getItemById(id);

    const changes: UpdateInventoryItemRecord = {};

    if (dto.sku !== undefined) {
      const sku = dto.sku.trim().toUpperCase();

      if (sku !== item.sku) {
        const duplicate =
          await this.inventoryItemsRepository.findBySkuExcludingId(sku, id);

        if (duplicate) {
          throw new ConflictException({
            code: 'ITEM_SKU_DUPLICATE',
            message: 'An inventory item with this SKU already exists.',
          });
        }

        changes.sku = sku;
      }
    }

    if (dto.name !== undefined) {
      const name = dto.name.trim();

      if (name !== item.name) {
        changes.name = name;
      }
    }

    if (dto.status !== undefined && dto.status !== item.status) {
      if (dto.status === 'archived') {
        const qty = await this.inventoryItemsRepository.getTotalStockQty(id);

        if (!new Decimal(qty).isZero()) {
          throw new ConflictException({
            code: 'ITEM_HAS_STOCK',
            message:
              'Item cannot be archived while it still has stock on hand.',
            qty_on_hand: new Decimal(qty).toFixed(4),
          });
        }
      }

      changes.status = dto.status;
    }

    if (
      dto.allow_negative_stock !== undefined &&
      dto.allow_negative_stock !== item.allow_negative_stock
    ) {
      assertOwnerForNegativeStock(user);
      changes.allow_negative_stock = dto.allow_negative_stock;
    }

    if (
      dto.accounting_class !== undefined &&
      dto.accounting_class !== item.accounting_class
    ) {
      changes.accounting_class = dto.accounting_class;
    }

    if (Object.keys(changes).length === 0) {
      throw new BadRequestException({
        code: 'NOTHING_TO_UPDATE',
        message: 'No changes were provided.',
      });
    }

    try {
      const updated = await this.inventoryItemsRepository.update(id, changes);

      if (!updated) {
        throw new NotFoundException({
          code: 'ITEM_NOT_FOUND',
          message: 'Inventory item was not found.',
        });
      }

      return updated;
    } catch (error: unknown) {
      if (isUniqueViolation(error)) {
        throw new ConflictException({
          code: 'ITEM_SKU_DUPLICATE',
          message: 'An inventory item with this SKU already exists.',
        });
      }

      throw error;
    }
  }
}
