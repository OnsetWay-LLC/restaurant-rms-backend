import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import {
  ComboSlotDto,
  ComboSlotItemDto,
  CreateComboDto,
  ListCombosQueryDto,
  UpdateComboDto,
  UpdateComboSlotDto,
} from './dto/combo.dto';

import { MenuCombosRepository } from './menu-combos.repository';
import type { Combo, ComboDetail } from './menu-combos.types';
import { TaxGroupLookupService } from '../tax/tax-group-lookup.service';
import { MenuRepository } from './menu.repository';

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === '23505'
  );
}

/*
 * FR-MNU-005 — combos / meals.
 * An active combo needs at least one slot; every slot needs at least
 * max(min_select, 1) active items (422 EMPTY_COMBO_SLOT).
 */
@Injectable()
export class MenuCombosService {
  constructor(
    private readonly repository: MenuCombosRepository,
    private readonly menuRepository: MenuRepository,
    private readonly taxGroups: TaxGroupLookupService,
  ) {}

  async list(query: ListCombosQueryDto): Promise<ComboDetail[]> {
    const combos = await this.repository.listCombos({
      status: query.status,
      branch_id: query.branch_id,
    });

    return this.withSlots(this.repository.knex, combos);
  }

  async get(id: string): Promise<ComboDetail> {
    const combo = await this.repository.findCombo(this.repository.knex, id);

    if (!combo) {
      throw new NotFoundException({
        code: 'COMBO_NOT_FOUND',
        message: 'Combo was not found.',
      });
    }

    const [detail] = await this.withSlots(this.repository.knex, [combo]);

    return detail;
  }

  async create(dto: CreateComboDto, actorUserId: string): Promise<ComboDetail> {
    const branchId = await this.resolvePlacement(
      dto.category_id ?? null,
      dto.branch_id ?? null,
    );
    const status = dto.status ?? 'draft';
    const taxGroupCode =
      (await this.taxGroups.normalize(dto.default_tax_group_code)) ?? null;

    const id = await this.repository.knex.transaction(async (trx) => {
      const comboId = await this.repository.insertCombo(trx, {
        name: dto.name.trim(),
        description: dto.description?.trim() || null,
        base_price: new Decimal(dto.base_price).toFixed(4),
        category_id: dto.category_id ?? null,
        branch_id: branchId,
        default_tax_group_code: taxGroupCode,
        status,
        sort_order: dto.sort_order ?? 0,
        is_featured: dto.is_featured ?? false,
        badge_label: dto.badge_label?.trim() || null,
        archived_at: status === 'archived' ? new Date() : null,
        created_by: actorUserId,
      });

      for (const [index, slot] of (dto.slots ?? []).entries()) {
        await this.addSlotRows(trx, comboId, branchId, slot, index);
      }

      if (status === 'active') await this.assertSellable(trx, comboId);

      return comboId;
    });

    return this.get(id);
  }

  async update(
    id: string,
    dto: UpdateComboDto,
    actorUserId: string,
  ): Promise<ComboDetail> {
    const taxGroupCode = await this.taxGroups.normalize(
      dto.default_tax_group_code,
    );

    await this.repository.knex.transaction(async (trx) => {
      const combo = await this.lock(trx, id);
      const data: Record<string, unknown> = {};

      if (dto.name !== undefined) data.name = dto.name.trim();
      if (dto.description !== undefined)
        data.description = dto.description?.trim() || null;
      if (dto.base_price !== undefined)
        data.base_price = new Decimal(dto.base_price).toFixed(4);
      if (taxGroupCode !== undefined)
        data.default_tax_group_code = taxGroupCode;
      if (dto.sort_order !== undefined) data.sort_order = dto.sort_order;
      if (dto.is_featured !== undefined) data.is_featured = dto.is_featured;
      if (dto.badge_label !== undefined)
        data.badge_label = dto.badge_label?.trim() || null;

      if (dto.category_id !== undefined) {
        await this.resolvePlacement(dto.category_id, combo.branch_id);
        data.category_id = dto.category_id;
      }

      if (dto.status !== undefined && dto.status !== combo.status) {
        data.status = dto.status;
        data.archived_at = dto.status === 'archived' ? new Date() : null;
      }

      if (Object.keys(data).length === 0) {
        throw new UnprocessableEntityException({
          code: 'NOTHING_TO_UPDATE',
          message: 'At least one field is required.',
        });
      }

      await this.repository.updateCombo(trx, id, {
        ...data,
        updated_by: actorUserId,
      });

      if ((dto.status ?? combo.status) === 'active')
        await this.assertSellable(trx, id);
    });

    return this.get(id);
  }

  async addSlot(
    id: string,
    dto: ComboSlotDto,
    actorUserId: string,
  ): Promise<ComboDetail> {
    await this.repository.knex.transaction(async (trx) => {
      const combo = await this.lock(trx, id);
      const slots = await this.repository.listSlots(trx, [id]);

      await this.addSlotRows(trx, id, combo.branch_id, dto, slots.length);
      await this.touch(trx, combo, actorUserId);
    });

    return this.get(id);
  }

  async updateSlot(
    id: string,
    slotId: string,
    dto: UpdateComboSlotDto,
    actorUserId: string,
  ): Promise<ComboDetail> {
    await this.repository.knex.transaction(async (trx) => {
      const combo = await this.lock(trx, id);
      const slot = await this.loadSlot(trx, id, slotId);
      const min = dto.min_select ?? slot.min_select;
      const max = dto.max_select ?? slot.max_select;

      this.assertRange(min, max);

      const data: Record<string, unknown> = {};

      if (dto.name !== undefined) data.name = dto.name.trim();
      if (dto.min_select !== undefined) data.min_select = dto.min_select;
      if (dto.max_select !== undefined) data.max_select = dto.max_select;
      if (dto.sort_order !== undefined) data.sort_order = dto.sort_order;

      if (Object.keys(data).length === 0) {
        throw new UnprocessableEntityException({
          code: 'NOTHING_TO_UPDATE',
          message: 'At least one field is required.',
        });
      }

      await this.repository.updateSlot(trx, slotId, data);
      await this.touch(trx, combo, actorUserId);
    });

    return this.get(id);
  }

  async removeSlot(
    id: string,
    slotId: string,
    actorUserId: string,
  ): Promise<ComboDetail> {
    await this.repository.knex.transaction(async (trx) => {
      const combo = await this.lock(trx, id);

      await this.loadSlot(trx, id, slotId);
      await this.repository.deleteSlot(trx, slotId);
      await this.touch(trx, combo, actorUserId);
    });

    return this.get(id);
  }

  async addSlotItem(
    id: string,
    slotId: string,
    dto: ComboSlotItemDto,
    actorUserId: string,
  ): Promise<ComboDetail> {
    await this.repository.knex.transaction(async (trx) => {
      const combo = await this.lock(trx, id);

      await this.loadSlot(trx, id, slotId);
      await this.insertSlotItems(trx, slotId, combo.branch_id, [dto]);
      await this.touch(trx, combo, actorUserId);
    });

    return this.get(id);
  }

  async removeSlotItem(
    id: string,
    slotId: string,
    itemId: string,
    actorUserId: string,
  ): Promise<ComboDetail> {
    await this.repository.knex.transaction(async (trx) => {
      const combo = await this.lock(trx, id);

      await this.loadSlot(trx, id, slotId);

      if ((await this.repository.deleteSlotItem(trx, slotId, itemId)) === 0) {
        throw new NotFoundException({
          code: 'SLOT_ITEM_NOT_FOUND',
          message: 'The item is not in this slot.',
        });
      }

      await this.touch(trx, combo, actorUserId);
    });

    return this.get(id);
  }

  /* ------------------------------ helpers ------------------------- */

  /*
   * Re-checks an active combo after every slot change.
   */
  private async touch(
    trx: Knex.Transaction,
    combo: Combo,
    actorUserId: string,
  ): Promise<void> {
    await this.repository.updateCombo(trx, combo.id, {
      updated_by: actorUserId,
    });

    if (combo.status === 'active') await this.assertSellable(trx, combo.id);
  }

  private async assertSellable(
    trx: Knex.Transaction,
    comboId: string,
  ): Promise<void> {
    const slots = await this.repository.listSlots(trx, [comboId]);

    if (slots.length === 0) {
      throw new UnprocessableEntityException({
        code: 'COMBO_WITHOUT_SLOTS',
        message: 'An active combo needs at least one slot.',
      });
    }

    const items = await this.repository.listSlotItems(
      trx,
      slots.map((slot) => slot.id),
    );

    for (const slot of slots) {
      const active = items.filter(
        (item) =>
          item.combo_slot_id === slot.id && item.item_status === 'active',
      ).length;

      if (active < Math.max(slot.min_select, 1)) {
        throw new UnprocessableEntityException({
          code: 'EMPTY_COMBO_SLOT',
          message:
            'Every slot needs enough active items for its minimum choice.',
          slot_id: slot.id,
          slot_name: slot.name,
          active_items: active,
          min_select: slot.min_select,
        });
      }
    }
  }

  private async addSlotRows(
    trx: Knex.Transaction,
    comboId: string,
    branchId: string | null,
    slot: ComboSlotDto,
    index: number,
  ): Promise<void> {
    const min = slot.min_select ?? 1;
    const max = slot.max_select ?? Math.max(min, 1);

    this.assertRange(min, max);

    const slotId = await this.repository.insertSlot(trx, {
      combo_id: comboId,
      name: slot.name.trim(),
      min_select: min,
      max_select: max,
      sort_order: slot.sort_order ?? index,
    });

    await this.insertSlotItems(trx, slotId, branchId, slot.items ?? []);
  }

  private async insertSlotItems(
    trx: Knex.Transaction,
    slotId: string,
    branchId: string | null,
    items: ComboSlotItemDto[],
  ): Promise<void> {
    if (items.length === 0) return;

    const ids = items.map((item) => item.item_id);

    if (new Set(ids).size !== ids.length) {
      throw new UnprocessableEntityException({
        code: 'DUPLICATE_SLOT_ITEM',
        message: 'An item is listed twice in the slot.',
      });
    }

    const found = await this.repository.findItems(trx, ids);

    for (const id of ids) {
      const item = found.find((row) => row.id === id);

      if (!item || item.status === 'archived') {
        throw new UnprocessableEntityException({
          code: 'INVALID_SLOT_ITEM',
          message: 'A slot item was not found or is archived.',
          item_id: id,
        });
      }

      if (item.branch_id && item.branch_id !== branchId) {
        throw new UnprocessableEntityException({
          code: 'ITEM_NOT_IN_BRANCH',
          message: 'A slot item belongs to another branch.',
          item_id: id,
        });
      }
    }

    try {
      await this.repository.insertSlotItems(
        trx,
        items.map((item, index) => ({
          combo_slot_id: slotId,
          item_id: item.item_id,
          price_delta: new Decimal(item.price_delta ?? 0).toFixed(4),
          sort_order: item.sort_order ?? index,
        })),
      );
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException({
          code: 'DUPLICATE_SLOT_ITEM',
          message: 'The item is already in this slot.',
        });
      }
      throw error;
    }
  }

  private assertRange(min: number, max: number): void {
    if (min > max) {
      throw new UnprocessableEntityException({
        code: 'INVALID_SELECTION_RANGE',
        message: 'min_select must not be more than max_select.',
      });
    }
  }

  /*
   * A combo under a branch-only category belongs to that branch.
   */
  private async resolvePlacement(
    categoryId: string | null,
    branchId: string | null,
  ): Promise<string | null> {
    if (branchId && !(await this.menuRepository.branchExists(branchId))) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch was not found.',
      });
    }

    if (!categoryId) return branchId;

    const category = await this.menuRepository.findCategory(
      this.menuRepository.knex,
      categoryId,
    );

    if (!category) {
      throw new NotFoundException({
        code: 'CATEGORY_NOT_FOUND',
        message: 'Menu category was not found.',
      });
    }

    if (category.branch_id && branchId && category.branch_id !== branchId) {
      throw new UnprocessableEntityException({
        code: 'CATEGORY_BRANCH_MISMATCH',
        message: 'The category belongs to another branch.',
      });
    }

    return category.branch_id ?? branchId;
  }

  private async withSlots(
    db: Knex | Knex.Transaction,
    combos: Combo[],
  ): Promise<ComboDetail[]> {
    const slots = await this.repository.listSlots(
      db,
      combos.map((combo) => combo.id),
    );
    const items = await this.repository.listSlotItems(
      db,
      slots.map((slot) => slot.id),
    );

    return combos.map((combo) => ({
      ...combo,
      slots: slots
        .filter((slot) => slot.combo_id === combo.id)
        .map((slot) => ({
          ...slot,
          items: items.filter((item) => item.combo_slot_id === slot.id),
        })),
    }));
  }

  private async lock(trx: Knex.Transaction, id: string): Promise<Combo> {
    const combo = await this.repository.findCombo(trx, id);

    if (!combo) {
      throw new NotFoundException({
        code: 'COMBO_NOT_FOUND',
        message: 'Combo was not found.',
      });
    }

    return combo;
  }

  private async loadSlot(
    trx: Knex.Transaction,
    comboId: string,
    slotId: string,
  ) {
    const slot = await this.repository.findSlot(trx, comboId, slotId);

    if (!slot) {
      throw new NotFoundException({
        code: 'SLOT_NOT_FOUND',
        message: 'Combo slot was not found.',
      });
    }

    return slot;
  }
}
