import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import { randomUUID } from 'node:crypto';

import { UomUnitsService } from '../../uom/uom-units.service';

import type { CreateInventoryItemDto } from './dto/create-inventory-item.dto';

import { InventoryItemsRepository } from './inventory-items.repository';

import type { InventoryItem } from './inventory-items.types';

@Injectable()
export class InventoryItemsService {
  constructor(
    private readonly inventoryItemsRepository: InventoryItemsRepository,
    private readonly uomUnitsService: UomUnitsService,
  ) {}

  getItems(): Promise<InventoryItem[]> {
    return this.inventoryItemsRepository.findAll();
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

  async createItem(dto: CreateInventoryItemDto): Promise<InventoryItem> {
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

      requires_batch_tracking: dto.requires_batch_tracking ?? false,

      costing_method: dto.costing_method ?? 'weighted_average',

      moving_avg_cost: 0,

      reorder_level: null,
      reorder_qty: null,
      reorder_uom_id: null,

      status: 'active',
    });
  }
}
