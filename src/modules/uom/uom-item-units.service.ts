import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import Decimal from 'decimal.js';

import type { CreateItemUnitLinkDto } from './dto/create-item-unit-link.dto';
import type { ReviseItemUnitFactorDto } from './dto/revise-item-unit-factor.dto';
import type { SetItemBaseUnitDto } from './dto/set-item-base-unit.dto';
import type { SetItemDefaultUnitsDto } from './dto/set-item-default-units.dto';

import {
  UomConcurrentRevisionError,
  UomItemUnitsRepository,
} from './uom-item-units.repository';

import { UomUnitsService } from './uom-units.service';

import type {
  SetUomItemDefaultUnits,
  UomItemDefaultUnits,
  UomItemUnit,
  UomItemUnitHierarchyResult,
  UomItemUnitHistoryResult,
  UomItemUnitListResult,
  UomItemUnitRevisionResult,
} from './uom-item-units.types';
import type { UpdateItemUnitDisplaySettingsDto } from './dto/update-item-unit-display-settings.dto';
function hasPostgresCode(error: unknown, code: string): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return false;
  }

  return (error as { code?: unknown }).code === code;
}

@Injectable()
export class UomItemUnitsService {
  constructor(
    private readonly uomItemUnitsRepository: UomItemUnitsRepository,
    private readonly uomUnitsService: UomUnitsService,
  ) {}

  async setBaseUnit(
    itemId: string,
    dto: SetItemBaseUnitDto,
  ): Promise<UomItemUnit> {
    if (!dto.unit_id) {
      throw new UnprocessableEntityException({
        code: 'BASE_UNIT_REQUIRED',
        message: 'Base unit is required.',
      });
    }

    const itemExists = await this.uomItemUnitsRepository.itemExists(itemId);

    if (!itemExists) {
      throw new NotFoundException({
        code: 'ITEM_NOT_FOUND',
        message: 'Inventory item was not found.',
      });
    }

    const unit = await this.uomUnitsService.getUnitById(dto.unit_id);

    if (!unit.is_active) {
      throw new UnprocessableEntityException({
        code: 'UNIT_INACTIVE',
        message: 'Inactive UOM cannot be used as item base unit.',
      });
    }

    /*
     * BASE_UNIT_LOCKED_HAS_MOVEMENTS — the base unit cannot be
     * changed once the item has stock movements.
     */
    const currentBase =
      await this.uomItemUnitsRepository.findCurrentBaseByItem(itemId);

    if (
      currentBase &&
      currentBase.unit_id !== unit.id &&
      (await this.uomItemUnitsRepository.itemHasStockMovements(itemId))
    ) {
      throw new ConflictException({
        code: 'BASE_UNIT_LOCKED_HAS_MOVEMENTS',
        message:
          'Base unit cannot be changed because the item has stock movements.',
      });
    }

    if (currentBase && currentBase.unit_id !== unit.id) {
      /* the new base cannot be a unit the item already uses as an alternate (unique item/unit link) */
      const alreadyLinked =
        await this.uomItemUnitsRepository.findCurrentByItemAndUnit(
          itemId,
          unit.id,
        );

      if (alreadyLinked) {
        throw new ConflictException({
          code: 'BASE_UNIT_ALREADY_LINKED',
          message:
            'This unit is already linked to the item as an alternate unit. Remove that link first.',
        });
      }

      /* same category rule as linking an alternate unit */
      const currentBaseUnit = await this.uomUnitsService.getUnitById(
        currentBase.unit_id,
      );

      if (currentBaseUnit.category_id !== unit.category_id) {
        throw new UnprocessableEntityException({
          code: 'CATEGORY_MISMATCH',
          message:
            'The new base unit must belong to the same category as the current base unit.',
        });
      }
    }

    return this.uomItemUnitsRepository.setBaseUnit(itemId, unit.id);
  }

  async getItemUnits(
    itemId: string,
    page = 1,
    limit = 20,
  ): Promise<UomItemUnitListResult> {
    const itemExists = await this.uomItemUnitsRepository.itemExists(itemId);

    if (!itemExists) {
      throw new NotFoundException({
        code: 'ITEM_NOT_FOUND',
        message: 'Inventory item was not found.',
      });
    }

    const offset = (page - 1) * limit;

    const [items, total] = await Promise.all([
      this.uomItemUnitsRepository.findCurrentByItem(itemId, limit, offset),

      this.uomItemUnitsRepository.countCurrentByItem(itemId),
    ]);

    return {
      items,
      total,
      page,
      limit,
    };
  }

  async addAlternativeUnit(
    itemId: string,
    dto: CreateItemUnitLinkDto,
  ): Promise<UomItemUnit> {
    const itemExists = await this.uomItemUnitsRepository.itemExists(itemId);

    if (!itemExists) {
      throw new NotFoundException({
        code: 'ITEM_NOT_FOUND',
        message: 'Inventory item was not found.',
      });
    }

    const baseLink =
      await this.uomItemUnitsRepository.findCurrentBaseByItem(itemId);

    if (!baseLink) {
      throw new UnprocessableEntityException({
        code: 'BASE_UNIT_REQUIRED',
        message: 'Item must have a base unit before adding units.',
      });
    }

    const alternativeUnit = await this.uomUnitsService.getUnitById(dto.unit_id);

    if (!alternativeUnit.is_active) {
      throw new UnprocessableEntityException({
        code: 'UNIT_INACTIVE',
        message: 'Inactive UOM cannot be linked to an item.',
      });
    }

    const baseUnit = await this.uomUnitsService.getUnitById(baseLink.unit_id);

    if (alternativeUnit.category_id !== baseUnit.category_id) {
      throw new UnprocessableEntityException({
        code: 'CATEGORY_MISMATCH',
        message:
          'Alternative unit must belong to the same category as the item base unit.',
      });
    }

    const existingLink =
      await this.uomItemUnitsRepository.findCurrentByItemAndUnit(
        itemId,
        alternativeUnit.id,
      );

    if (existingLink) {
      throw new ConflictException({
        code: 'ALTERNATE_UNIT_ALREADY_LINKED',
        message: 'This UOM is already linked to the item.',
      });
    }

    let parentItemUnitId: string | null = null;

    let levelOrder = 0;

    let factorToParent = 1;

    let factorToBase: Decimal;

    /*
     * Compound unit.
     */
    if (dto.parent_item_unit_id) {
      if (dto.factor_to_parent === undefined || dto.factor_to_parent <= 0) {
        throw new UnprocessableEntityException({
          code: 'INVALID_FACTOR',
          message: 'factor_to_parent must be greater than zero.',
        });
      }

      const parent = await this.uomItemUnitsRepository.findCurrentById(
        itemId,
        dto.parent_item_unit_id,
      );

      if (!parent || !parent.is_active) {
        throw new UnprocessableEntityException({
          code: 'PARENT_UNIT_NOT_FOUND',
          message:
            'Parent unit must be an active unit linked to the same item.',
        });
      }

      /*
       * Defensive cycle check.
       */
      const visited = new Set<string>();

      let current: UomItemUnit | undefined = parent;

      while (current) {
        if (visited.has(current.id)) {
          throw new UnprocessableEntityException({
            code: 'CIRCULAR_UNIT_HIERARCHY',
            message: 'Circular unit hierarchy is not allowed.',
          });
        }

        visited.add(current.id);

        if (!current.parent_item_unit_id) {
          break;
        }

        current = await this.uomItemUnitsRepository.findCurrentById(
          itemId,
          current.parent_item_unit_id,
        );
      }

      levelOrder = parent.level_order + 1;

      if (levelOrder > 5) {
        throw new UnprocessableEntityException({
          code: 'MAX_UNIT_LEVELS_EXCEEDED',
          message: 'Maximum UOM hierarchy depth is 5 levels.',
        });
      }

      parentItemUnitId = parent.id;

      factorToParent = dto.factor_to_parent;

      factorToBase = new Decimal(parent.factor_to_base).mul(
        dto.factor_to_parent,
      );
    } else {
      /*
       * Normal alternative unit.
       */
      if (dto.factor_to_base === undefined || dto.factor_to_base <= 0) {
        throw new UnprocessableEntityException({
          code: 'INVALID_FACTOR',
          message: 'factor_to_base must be greater than zero.',
        });
      }

      factorToBase = new Decimal(dto.factor_to_base);
    }

    const roles: UomItemUnit['roles'] = ['alternate'];

    for (const role of dto.roles ?? []) {
      if (!roles.includes(role)) {
        roles.push(role);
      }
    }

    let created: UomItemUnit;

    try {
      created = await this.uomItemUnitsRepository.createItemUnit({
        item_id: itemId,

        unit_id: alternativeUnit.id,

        roles,

        parent_item_unit_id: parentItemUnitId,

        level_order: levelOrder,

        factor_to_parent: factorToParent,

        factor_to_base: Number(factorToBase.toFixed(6)),
      });
    } catch (error: unknown) {
      if (hasPostgresCode(error, '23505')) {
        throw new ConflictException({
          code: 'ALTERNATE_UNIT_ALREADY_LINKED',
          message: 'This UOM is already linked to the item.',
        });
      }

      throw error;
    }

    const defaults: SetUomItemDefaultUnits = {};

    if (roles.includes('purchase')) {
      defaults.purchase_unit_id = created.unit_id;
    }

    if (roles.includes('issue')) {
      defaults.issue_unit_id = created.unit_id;
    }

    if (roles.includes('sale')) {
      defaults.sale_unit_id = created.unit_id;
    }

    if (Object.keys(defaults).length > 0) {
      await this.uomItemUnitsRepository.setDefaultUnits(itemId, defaults);
    }

    return created;
  }

  async getDefaultUnits(itemId: string): Promise<UomItemDefaultUnits> {
    const itemExists = await this.uomItemUnitsRepository.itemExists(itemId);

    if (!itemExists) {
      throw new NotFoundException({
        code: 'ITEM_NOT_FOUND',
        message: 'Inventory item was not found.',
      });
    }

    const links =
      await this.uomItemUnitsRepository.findAllCurrentByItem(itemId);

    const baseLink = links.find(
      (link) => link.is_active && link.roles.includes('base'),
    );

    if (!baseLink) {
      throw new UnprocessableEntityException({
        code: 'BASE_UNIT_REQUIRED',
        message: 'Item must have a base unit before configuring default units.',
      });
    }

    const purchaseLink = links.find(
      (link) => link.is_active && link.roles.includes('purchase'),
    );

    const issueLink = links.find(
      (link) => link.is_active && link.roles.includes('issue'),
    );

    const saleLink = links.find(
      (link) => link.is_active && link.roles.includes('sale'),
    );

    return {
      item_id: itemId,

      purchase_unit_id: purchaseLink?.unit_id ?? baseLink.unit_id,

      issue_unit_id: issueLink?.unit_id ?? baseLink.unit_id,

      sale_unit_id: saleLink?.unit_id ?? null,
    };
  }

  async setDefaultUnits(
    itemId: string,
    dto: SetItemDefaultUnitsDto,
  ): Promise<UomItemDefaultUnits> {
    const itemExists = await this.uomItemUnitsRepository.itemExists(itemId);

    if (!itemExists) {
      throw new NotFoundException({
        code: 'ITEM_NOT_FOUND',
        message: 'Inventory item was not found.',
      });
    }

    const links =
      await this.uomItemUnitsRepository.findAllCurrentByItem(itemId);

    const baseLink = links.find(
      (link) => link.is_active && link.roles.includes('base'),
    );

    if (!baseLink) {
      throw new UnprocessableEntityException({
        code: 'BASE_UNIT_REQUIRED',
        message: 'Item must have a base unit before configuring default units.',
      });
    }

    const unitIds = [
      dto.purchase_unit_id,
      dto.issue_unit_id,
      dto.sale_unit_id,
    ].filter((unitId): unitId is string => typeof unitId === 'string');

    for (const unitId of new Set(unitIds)) {
      const linkedUnit = links.find(
        (link) => link.unit_id === unitId && link.is_active,
      );

      if (!linkedUnit) {
        throw new UnprocessableEntityException({
          code: 'UNIT_NOT_LINKED_TO_ITEM',
          message: 'Default unit must already be linked to the item.',
        });
      }

      const unit = await this.uomUnitsService.getUnitById(unitId);

      if (!unit.is_active) {
        throw new UnprocessableEntityException({
          code: 'UNIT_INACTIVE',
          message: 'Inactive UOM cannot be used as an item default unit.',
        });
      }
    }

    const values: SetUomItemDefaultUnits = {};

    if (Object.prototype.hasOwnProperty.call(dto, 'purchase_unit_id')) {
      values.purchase_unit_id = dto.purchase_unit_id ?? null;
    }

    if (Object.prototype.hasOwnProperty.call(dto, 'issue_unit_id')) {
      values.issue_unit_id = dto.issue_unit_id ?? null;
    }

    if (Object.prototype.hasOwnProperty.call(dto, 'sale_unit_id')) {
      values.sale_unit_id = dto.sale_unit_id ?? null;
    }

    await this.uomItemUnitsRepository.setDefaultUnits(itemId, values);

    return this.getDefaultUnits(itemId);
  }

  async getHierarchy(itemId: string): Promise<UomItemUnitHierarchyResult> {
    const itemExists = await this.uomItemUnitsRepository.itemExists(itemId);

    if (!itemExists) {
      throw new NotFoundException({
        code: 'ITEM_NOT_FOUND',
        message: 'Inventory item was not found.',
      });
    }

    const items = await this.uomItemUnitsRepository.findHierarchy(itemId);

    return {
      item_id: itemId,
      items,
    };
  }

  async reviseFactor(
    itemId: string,
    unitLinkId: string,
    dto: ReviseItemUnitFactorDto,
  ): Promise<UomItemUnitRevisionResult> {
    if (dto.new_factor <= 0) {
      throw new UnprocessableEntityException({
        code: 'INVALID_FACTOR',
        message: 'new_factor must be greater than zero.',
      });
    }

    const link = await this.uomItemUnitsRepository.findAnyVersionById(
      itemId,
      unitLinkId,
    );

    if (!link) {
      throw new NotFoundException({
        code: 'UNIT_LINK_NOT_FOUND',
        message: 'Item UOM link was not found.',
      });
    }

    /*
     * Cannot revise an old
     * historical version.
     */
    if (link.effective_to !== null) {
      throw new ConflictException({
        code: 'CONCURRENT_REVISION_CONFLICT',
        message: 'This UOM link is no longer the current version.',
      });
    }

    /*
     * Base Unit factor is
     * permanently 1.
     */
    if (link.roles.includes('base') && dto.new_factor !== 1) {
      throw new UnprocessableEntityException({
        code: 'INVALID_FACTOR',
        message: 'Base unit factor must remain equal to 1.',
      });
    }

    const oldFactor = link.parent_item_unit_id
      ? Number(link.factor_to_parent)
      : Number(link.factor_to_base);

    try {
      const result = await this.uomItemUnitsRepository.reviseFactor(
        itemId,
        unitLinkId,
        dto.new_factor,
        dto.reason,
      );

      return {
        item: result.item,

        created_new_version: result.createdNewVersion,

        warning:
          oldFactor === dto.new_factor
            ? 'No effective change in factor value.'
            : null,
      };
    } catch (error: unknown) {
      if (error instanceof UomConcurrentRevisionError) {
        throw new ConflictException({
          code: 'CONCURRENT_REVISION_CONFLICT',
          message: 'Another revision changed this UOM link. Reload and retry.',
        });
      }

      throw error;
    }
  }

  async getFactorHistory(
    itemId: string,
    unitLinkId: string,
    page = 1,
    limit = 20,
  ): Promise<UomItemUnitHistoryResult> {
    const link = await this.uomItemUnitsRepository.findAnyVersionById(
      itemId,
      unitLinkId,
    );

    if (!link) {
      throw new NotFoundException({
        code: 'UNIT_LINK_NOT_FOUND',
        message: 'Item UOM link was not found.',
      });
    }

    const offset = (page - 1) * limit;

    const [items, total] = await Promise.all([
      this.uomItemUnitsRepository.findHistory(
        itemId,
        link.unit_id,
        limit,
        offset,
      ),

      this.uomItemUnitsRepository.countHistory(itemId, link.unit_id),
    ]);

    return {
      items,
      total,
      page,
      limit,
    };
  }
  async updateDisplaySettings(
    itemId: string,
    unitLinkId: string,
    dto: UpdateItemUnitDisplaySettingsDto,
  ): Promise<UomItemUnit> {
    const link = await this.uomItemUnitsRepository.findCurrentById(
      itemId,
      unitLinkId,
    );

    if (!link) {
      throw new NotFoundException({
        code: 'UNIT_LINK_NOT_FOUND',
        message: 'Item UOM link was not found.',
      });
    }

    if (!dto.show_dual_display) {
      const updated = await this.uomItemUnitsRepository.updateDisplaySettings(
        itemId,
        unitLinkId,
        {
          show_dual_display: false,
          dual_display_unit_id: null,
        },
      );

      if (!updated) {
        throw new NotFoundException({
          code: 'UNIT_LINK_NOT_FOUND',
          message: 'Item UOM link was not found.',
        });
      }

      return updated;
    }

    if (!dto.dual_display_unit_id) {
      throw new UnprocessableEntityException({
        code: 'DUAL_DISPLAY_UNIT_REQUIRED',
        message: 'Dual display unit is required when dual display is enabled.',
      });
    }

    const referenceLink =
      await this.uomItemUnitsRepository.findCurrentByItemAndUnit(
        itemId,
        dto.dual_display_unit_id,
      );

    if (!referenceLink || !referenceLink.is_active) {
      throw new UnprocessableEntityException({
        code: 'UNIT_NOT_LINKED_TO_ITEM',
        message:
          'Dual display unit must be an active unit linked to the same item.',
      });
    }

    const sourceUnit = await this.uomUnitsService.getUnitById(link.unit_id);

    const referenceUnit = await this.uomUnitsService.getUnitById(
      referenceLink.unit_id,
    );

    /*
     * Same category is directly valid.
     * Cross-category display is handled
     * only by the central conversion logic
     * when density exists.
     */
    if (sourceUnit.category_id !== referenceUnit.category_id) {
      throw new UnprocessableEntityException({
        code: 'CATEGORY_MISMATCH',
        message: 'Dual display unit must belong to a convertible category.',
      });
    }

    const updated = await this.uomItemUnitsRepository.updateDisplaySettings(
      itemId,
      unitLinkId,
      {
        show_dual_display: true,
        dual_display_unit_id: dto.dual_display_unit_id,
      },
    );

    if (!updated) {
      throw new NotFoundException({
        code: 'UNIT_LINK_NOT_FOUND',
        message: 'Item UOM link was not found.',
      });
    }

    return updated;
  }
}
