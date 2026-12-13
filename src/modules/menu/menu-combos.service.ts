import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { assertBranchInScope } from '../../auth/authorization/data-scope';
import type { DataScope } from '../../auth/authorization/data-scope';

import {
  ComboSlotDto,
  ComboSlotItemDto,
  CreateComboDto,
  ListCombosQueryDto,
  UpdateComboChoiceDto,
  UpdateComboDto,
  UpdateComboSlotDto,
} from './dto/combo.dto';
import { ReorderDto } from './dto/category.dto';
import { AddBarcodeDto } from './dto/item.dto';

import { checkV2Slot, storedBounds } from './menu-combo-meals';
import type { ChoiceLite, SlotIssue } from './menu-combo-meals';
import { MenuCombosRepository } from './menu-combos.repository';
import type { Combo, ComboDetail } from './menu-combos.types';
import { TaxGroupLookupService } from '../tax/tax-group-lookup.service';
import { MenuConfigRepository } from './menu-config.repository';
import { SALES_CHANNELS } from './menu-config.types';
import { normalizeChannels } from './menu-extras.helpers';
import type { ItemPrices, ItemTaxGroups } from './menu-config.types';
import { removeMenuImage, saveMenuImage } from './menu-image-storage';
import { MenuLocaleService } from './menu-locale.service';
import { logBasePriceChange } from './menu-price-log';
import type { MenuSettings } from './menu-locale.service';
import { assertChannel } from './menu-pricing.service';
import { categoryTaxGroup } from './menu-tax.helpers';
import { MenuRepository } from './menu.repository';
import type { UploadedImage } from './menu.types';

const COMBO_IMAGE_FOLDER = 'menu/combos';

function isUniqueViolation(error: unknown, constraint?: string): boolean {
  if (typeof error !== 'object' || error === null) return false;

  const pg = error as { code?: unknown; constraint?: unknown };

  return pg.code === '23505' && (!constraint || pg.constraint === constraint);
}

function rethrowSku(error: unknown): never {
  if (isUniqueViolation(error, 'uq_mnu_combos_sku')) {
    throw new ConflictException({
      code: 'DUPLICATE_SKU',
      message: 'This SKU is already used by another combo.',
    });
  }

  throw error;
}

/*
 * FR-MNU-005 — combos / meals.
 * An active combo needs at least one slot; every slot needs at least
 * max(min_select, 1) active items (422 EMPTY_COMBO_SLOT).
 * 2.15 (2026-10-20): a combo has what an item has — names in the menu
 * languages, sku, barcodes, image, calories / allergens, channel,
 * branch and currency prices, tax group per channel and a schedule.
 */
@Injectable()
export class MenuCombosService {
  constructor(
    private readonly repository: MenuCombosRepository,
    private readonly menuRepository: MenuRepository,
    private readonly taxGroups: TaxGroupLookupService,
    private readonly configRepository: MenuConfigRepository,
    private readonly locale: MenuLocaleService,
  ) {}

  async list(query: ListCombosQueryDto): Promise<ComboDetail[]> {
    const combos = await this.repository.listCombos({
      status: query.status,
      branch_id: query.branch_id,
    });

    return this.withSlots(this.repository.knex, combos);
  }

  async get(id: string): Promise<ComboDetail> {
    const combo = await this.repository.findComboView(id);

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
    const settings = await this.locale.settings();
    const names = this.requiredNames(settings, {}, dto.name, dto.names, 150);
    const descriptions = this.locale.mergeTranslations(
      settings,
      {},
      dto.description,
      dto.descriptions,
      { field: 'descriptions', required: false, maxLength: 500 },
    );
    const badges = this.locale.mergeTranslations(
      settings,
      {},
      dto.badge_label,
      dto.badge_labels,
      { field: 'badge_labels', required: false, maxLength: 40 },
    );
    const channels =
      dto.channels === undefined
        ? [...SALES_CHANNELS]
        : normalizeChannels(dto.channels);
    const currencyPrices = this.locale.mergeCurrencyPrices(
      settings,
      {},
      dto.currency_prices,
    );

    if (status === 'active')
      this.locale.assertCurrencyPricesComplete(settings, currencyPrices);

    const id = await this.repository.knex.transaction(async (trx) => {
      const comboId = await this.repository
        .insertCombo(trx, {
          name: names.primary,
          names: names.map,
          description: descriptions?.primary ?? null,
          descriptions: descriptions?.map ?? {},
          sku: dto.sku?.trim() || null,
          calories: dto.calories ?? null,
          allergens: dto.allergens ?? [],
          base_price: new Decimal(dto.base_price).toFixed(4),
          category_id: dto.category_id ?? null,
          branch_id: branchId,
          default_tax_group_code: taxGroupCode,
          status,
          sort_order: dto.sort_order ?? 0,
          is_featured: dto.is_featured ?? false,
          badge_label: badges?.primary ?? null,
          badge_labels: badges?.map ?? {},
          channels,
          archived_at: status === 'archived' ? new Date() : null,
          created_by: actorUserId,
        })
        .catch(rethrowSku);

      await this.configRepository.saveCurrencyPrices(
        trx,
        comboId,
        currencyPrices,
        actorUserId,
        'combo',
      );

      for (const [index, slot] of (dto.slots ?? []).entries()) {
        await this.addSlotRows(trx, comboId, branchId, slot, index, settings);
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
    const settings = await this.locale.settings();

    await this.repository.knex.transaction(async (trx) => {
      const combo = await this.lock(trx, id);
      const data: Record<string, unknown> = {};
      const names = this.locale.mergeTranslations(
        settings,
        combo.names,
        dto.name,
        dto.names,
        { field: 'names', required: true, maxLength: 150 },
      );
      const descriptions = this.locale.mergeTranslations(
        settings,
        combo.descriptions,
        dto.description,
        dto.descriptions,
        { field: 'descriptions', required: false, maxLength: 500 },
      );

      if (names) {
        data.name = names.primary;
        data.names = names.map;
      }

      if (descriptions) {
        data.description = descriptions.primary;
        data.descriptions = descriptions.map;
      }

      if (dto.sku !== undefined) data.sku = dto.sku?.trim() || null;
      if (dto.calories !== undefined) data.calories = dto.calories;
      if (dto.allergens !== undefined) data.allergens = dto.allergens;
      if (dto.base_price !== undefined)
        data.base_price = new Decimal(dto.base_price).toFixed(4);
      if (taxGroupCode !== undefined)
        data.default_tax_group_code = taxGroupCode;
      if (dto.sort_order !== undefined) data.sort_order = dto.sort_order;
      if (dto.is_featured !== undefined) data.is_featured = dto.is_featured;

      const badges = this.locale.mergeTranslations(
        settings,
        combo.badge_labels,
        dto.badge_label,
        dto.badge_labels,
        { field: 'badge_labels', required: false, maxLength: 40 },
      );

      if (badges) {
        data.badge_label = badges.primary;
        data.badge_labels = badges.map;
      }

      if (dto.channels !== undefined)
        data.channels = normalizeChannels(dto.channels);

      if (dto.category_id !== undefined) {
        await this.resolvePlacement(dto.category_id, combo.branch_id);
        data.category_id = dto.category_id;
      }

      if (dto.status !== undefined && dto.status !== combo.status) {
        data.status = dto.status;
        data.archived_at = dto.status === 'archived' ? new Date() : null;
      }

      if (Object.keys(data).length === 0 && dto.currency_prices === undefined) {
        throw new UnprocessableEntityException({
          code: 'NOTHING_TO_UPDATE',
          message: 'At least one field is required.',
        });
      }

      const currencyPrices = this.locale.mergeCurrencyPrices(
        settings,
        await this.configRepository.currencyPriceMap(id, 'combo', trx),
        dto.currency_prices,
      );
      const status = dto.status ?? combo.status;

      if (
        status === 'active' &&
        ((dto.status !== undefined && dto.status !== combo.status) ||
          dto.currency_prices !== undefined)
      ) {
        this.locale.assertCurrencyPricesComplete(settings, currencyPrices);
      }

      await this.repository
        .updateCombo(trx, id, {
          ...data,
          updated_by: actorUserId,
        })
        .catch(rethrowSku);

      if (
        typeof data.base_price === 'string' &&
        !new Decimal(data.base_price).equals(combo.base_price)
      ) {
        await logBasePriceChange(trx, {
          entityType: 'combo',
          id,
          oldPrice: combo.base_price,
          newPrice: data.base_price,
          currency: settings.base_currency,
          userId: actorUserId,
        });
      }

      if (dto.currency_prices !== undefined) {
        await this.configRepository.saveCurrencyPrices(
          trx,
          id,
          currencyPrices,
          actorUserId,
          'combo',
        );
      }

      if (status === 'active') await this.assertSellable(trx, id);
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

      await this.addSlotRows(
        trx,
        id,
        combo.branch_id,
        dto,
        slots.length,
        await this.locale.settings(),
      );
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
      const v2 = dto.mode !== undefined ? dto.mode : slot.mode;
      const included =
        dto.included !== undefined ? dto.included : (slot.included ?? []);
      const maxExtra = dto.max_extra ?? slot.max_extra;
      const touchesV2 =
        dto.mode !== undefined ||
        dto.included !== undefined ||
        dto.max_extra !== undefined;
      const min = dto.min_select ?? slot.min_select;
      const max = dto.max_select ?? slot.max_select;

      /* a v2 slot ignores the min/max sent: they are computed from `included` */
      if (v2 === null) this.assertRange(min, max);

      const data: Record<string, unknown> = {};
      const names = this.locale.mergeTranslations(
        await this.locale.settings(trx),
        slot.names,
        dto.name,
        dto.names,
        { field: 'names', required: true, maxLength: 120 },
      );

      if (names) {
        data.name = names.primary;
        data.names = names.map;
      }

      if (v2 === null) {
        if (dto.min_select !== undefined) data.min_select = dto.min_select;
        if (dto.max_select !== undefined) data.max_select = dto.max_select;

        if (touchesV2) {
          data.mode = null;
          data.included = JSON.stringify([]);
          data.max_extra = 0;
        }
      } else {
        const bounds = storedBounds(v2, included, maxExtra);

        data.mode = v2;
        data.included = JSON.stringify(included);
        data.max_extra = v2 === 'extra' ? maxExtra : 0;
        data.min_select = bounds.min;
        data.max_select = Math.max(bounds.max, 1);
      }

      if (dto.sort_order !== undefined) data.sort_order = dto.sort_order;

      if (Object.keys(data).length === 0) {
        throw new UnprocessableEntityException({
          code: 'NOTHING_TO_UPDATE',
          message: 'At least one field is required.',
        });
      }

      await this.repository.updateSlot(trx, slotId, data);
      await this.validateSlot(trx, slotId, dto.max_extra);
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
      await this.validateSlot(trx, slotId);
      await this.touch(trx, combo, actorUserId);
    });

    return this.get(id);
  }

  async removeSlotItem(
    id: string,
    slotId: string,
    itemId: string,
    actorUserId: string,
    choiceId?: string,
  ): Promise<ComboDetail> {
    await this.repository.knex.transaction(async (trx) => {
      const combo = await this.lock(trx, id);

      await this.loadSlot(trx, id, slotId);

      if (
        (await this.repository.deleteSlotItem(
          trx,
          slotId,
          itemId,
          choiceId,
        )) === 0
      ) {
        throw new NotFoundException({
          code: 'SLOT_ITEM_NOT_FOUND',
          message: 'The item is not in this slot.',
        });
      }

      await this.validateSlot(trx, slotId);
      await this.touch(trx, combo, actorUserId);
    });

    return this.get(id);
  }

  /* E6: change one choice without deleting and adding it again */
  async updateChoice(
    id: string,
    slotId: string,
    choiceId: string,
    dto: UpdateComboChoiceDto,
    actorUserId: string,
  ): Promise<ComboDetail> {
    await this.repository.knex.transaction(async (trx) => {
      const combo = await this.lock(trx, id);

      await this.loadSlot(trx, id, slotId);

      const data: Record<string, unknown> = {};

      if (dto.price_delta !== undefined)
        data.price_delta = new Decimal(dto.price_delta).toFixed(4);

      if (dto.extra_price !== undefined)
        data.extra_price =
          dto.extra_price === null
            ? null
            : new Decimal(dto.extra_price).toFixed(4);

      if (dto.preset_modifiers !== undefined)
        data.preset_modifiers = JSON.stringify(dto.preset_modifiers);

      if (dto.sort_order !== undefined) data.sort_order = dto.sort_order;

      if (Object.keys(data).length === 0) {
        throw new UnprocessableEntityException({
          code: 'NOTHING_TO_UPDATE',
          message: 'At least one field is required.',
        });
      }

      if (
        (await this.repository.updateSlotChoice(
          trx,
          slotId,
          choiceId,
          data,
        )) === 0
      ) {
        throw new NotFoundException({
          code: 'SLOT_ITEM_NOT_FOUND',
          message: 'The choice is not in this slot.',
        });
      }

      await this.validateSlot(trx, slotId);
      await this.touch(trx, combo, actorUserId);
    });

    return this.get(id);
  }

  /* ------------------------------ 2.15 ---------------------------- */

  async reorder(
    dto: ReorderDto,
    actorUserId: string,
  ): Promise<{ updated: number }> {
    await this.repository.knex.transaction(async (trx) => {
      for (const entry of dto.items) {
        await this.lock(trx, entry.id);
        await this.repository.updateCombo(trx, entry.id, {
          sort_order: entry.sort_order,
          updated_by: actorUserId,
        });
      }
    });

    return { updated: dto.items.length };
  }

  async setImage(
    id: string,
    file: UploadedImage | undefined,
    actorUserId: string,
  ): Promise<ComboDetail> {
    const combo = await this.get(id);

    if (!file) {
      throw new UnprocessableEntityException({
        code: 'IMAGE_REQUIRED',
        message: 'Send the image in the "file" field.',
      });
    }

    const saved = await saveMenuImage(file, COMBO_IMAGE_FOLDER);

    await this.repository.updateCombo(this.repository.knex, id, {
      image_path: saved.path,
      image_mime: saved.mime,
      updated_by: actorUserId,
    });
    await removeMenuImage(combo.image_path ?? null);

    return this.get(id);
  }

  async removeImage(id: string, actorUserId: string): Promise<ComboDetail> {
    const combo = await this.get(id);

    await this.repository.updateCombo(this.repository.knex, id, {
      image_path: null,
      image_mime: null,
      updated_by: actorUserId,
    });
    await removeMenuImage(combo.image_path ?? null);

    return this.get(id);
  }

  async addBarcode(
    id: string,
    dto: AddBarcodeDto,
    actorUserId: string,
  ): Promise<ComboDetail> {
    await this.get(id);

    const barcode = dto.barcode.trim();

    if (await this.repository.barcodeInUse(barcode)) {
      throw new ConflictException({
        code: 'DUPLICATE_BARCODE',
        message: 'This barcode is already used by an item or a combo.',
      });
    }

    try {
      await this.repository.knex.transaction(async (trx) => {
        if (dto.is_primary) await this.repository.clearPrimaryBarcode(trx, id);

        await this.repository.insertBarcode(trx, {
          combo_id: id,
          barcode,
          barcode_type: dto.barcode_type ?? 'ean13',
          is_primary: dto.is_primary ?? false,
          created_by: actorUserId,
        });
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException({
          code: 'DUPLICATE_BARCODE',
          message: 'This barcode is already used by an item or a combo.',
        });
      }
      throw error;
    }

    return this.get(id);
  }

  async removeBarcode(id: string, barcodeId: string): Promise<ComboDetail> {
    await this.get(id);

    if ((await this.repository.deleteBarcode(id, barcodeId)) === 0) {
      throw new NotFoundException({
        code: 'BARCODE_NOT_FOUND',
        message: 'Barcode was not found on this combo.',
      });
    }

    return this.get(id);
  }

  /*
   * Same shape as the item prices (item_id = the combo id).
   */
  async prices(id: string): Promise<ItemPrices> {
    const combo = await this.get(id);
    const channels = await this.configRepository.listChannelPrices(
      [id],
      'combo',
    );

    return {
      item_id: combo.id,
      is_open_price: false,
      base_price: combo.base_price,
      base_currency: combo.base_currency,
      currency_prices: combo.currency_prices,
      missing_currencies: (
        await this.locale.settings()
      ).extra_currencies.filter((code) => !combo.currency_prices[code]),
      channels: SALES_CHANNELS.map((channel) => {
        const own =
          channels.find((row) => row.channel === channel)?.price ?? null;

        return {
          channel,
          price: own,
          effective_price: own ?? combo.base_price,
        };
      }),
      branch_overrides: await this.configRepository.listBranchPrices(
        [id],
        undefined,
        'combo',
      ),
    };
  }

  async setChannelPrice(
    id: string,
    channelParam: string,
    price: number | null,
    actorUserId: string,
  ): Promise<ItemPrices> {
    const channel = assertChannel(channelParam);

    await this.get(id);

    if (price === null) {
      if (
        (await this.configRepository.deleteChannelPrice(
          id,
          channel,
          'combo',
        )) === 0
      ) {
        throw new NotFoundException({
          code: 'PRICE_NOT_FOUND',
          message: 'The combo has no price for this channel.',
        });
      }
    } else {
      await this.configRepository.upsertChannelPrice(
        id,
        channel,
        new Decimal(price).toFixed(4),
        actorUserId,
        'combo',
      );
    }

    return this.prices(id);
  }

  async setBranchPrice(
    id: string,
    branchId: string,
    channelParam: string,
    price: number | null,
    actorUserId: string,
    scope: DataScope,
  ): Promise<ItemPrices> {
    const channel = assertChannel(channelParam);
    const combo = await this.get(id);

    assertBranchInScope(scope, branchId);

    if (price === null) {
      if (
        (await this.configRepository.deleteBranchPrice(
          id,
          branchId,
          channel,
          'combo',
        )) === 0
      ) {
        throw new NotFoundException({
          code: 'PRICE_NOT_FOUND',
          message: 'The branch has no price override for this channel.',
        });
      }

      return this.prices(id);
    }

    if (!(await this.configRepository.findBranch(branchId))) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch was not found.',
      });
    }

    if (combo.branch_id && combo.branch_id !== branchId) {
      throw new UnprocessableEntityException({
        code: 'ITEM_NOT_IN_BRANCH',
        message: 'The combo belongs to another branch.',
      });
    }

    await this.configRepository.upsertBranchPrice(
      id,
      branchId,
      channel,
      new Decimal(price).toFixed(4),
      actorUserId,
      'combo',
    );

    return this.prices(id);
  }

  async setCurrencyPrice(
    id: string,
    currency: string,
    price: number | null,
    actorUserId: string,
  ): Promise<ComboDetail> {
    const combo = await this.get(id);
    const settings = await this.locale.settings();
    const prices = this.locale.mergeCurrencyPrices(
      settings,
      combo.currency_prices,
      { [currency]: price },
    );

    if (price === null && combo.status === 'active')
      this.locale.assertCurrencyPricesComplete(settings, prices);

    await this.repository.knex.transaction(async (trx) => {
      await this.configRepository.saveCurrencyPrices(
        trx,
        id,
        prices,
        actorUserId,
        'combo',
      );
    });

    return this.get(id);
  }

  async taxGroupsOf(id: string): Promise<ItemTaxGroups> {
    const combo = await this.get(id);
    const rows = await this.configRepository.listTaxGroups([id], 'combo');
    const categoryCode = categoryTaxGroup(
      await this.menuRepository.listCategories(true),
      combo.category_id,
    );
    const fallback = combo.default_tax_group_code ?? categoryCode;

    return {
      item_id: combo.id,
      default_tax_group_code: combo.default_tax_group_code,
      category_tax_group_code: categoryCode,
      channels: SALES_CHANNELS.map((channel) => {
        const own =
          rows.find((row) => row.channel === channel)?.tax_group_code ?? null;

        return {
          channel,
          tax_group_code: own,
          effective_tax_group_code: own ?? fallback,
        };
      }),
    };
  }

  async setTaxGroup(
    id: string,
    channelParam: string,
    code: string | null,
    actorUserId: string,
  ): Promise<ItemTaxGroups> {
    const channel = assertChannel(channelParam);

    await this.get(id);

    if (code === null) {
      if (
        (await this.configRepository.deleteTaxGroup(id, channel, 'combo')) === 0
      ) {
        throw new NotFoundException({
          code: 'TAX_GROUP_NOT_FOUND',
          message: 'The combo has no tax group for this channel.',
        });
      }

      return this.taxGroupsOf(id);
    }

    const checked = await this.taxGroups.normalize(code);

    if (!checked) {
      throw new UnprocessableEntityException({
        code: 'TAX_GROUP_REQUIRED',
        message: 'tax_group_code is required; use DELETE to remove it.',
      });
    }

    await this.configRepository.upsertTaxGroup(
      id,
      channel,
      checked,
      actorUserId,
      'combo',
    );

    return this.taxGroupsOf(id);
  }

  /* ------------------------------ helpers ------------------------- */

  private requiredNames(
    settings: MenuSettings,
    current: Record<string, string>,
    name: string | undefined,
    names: Record<string, string | null> | undefined,
    maxLength: number,
  ): { map: Record<string, string>; primary: string } {
    const merged = this.locale.mergeTranslations(
      settings,
      current,
      name,
      names,
      { field: 'names', required: true, maxLength },
    );

    if (!merged?.primary) {
      throw new UnprocessableEntityException({
        code: 'PRIMARY_NAME_REQUIRED',
        message: `names is required in the first menu language (${settings.primary_language}).`,
        field: 'names',
        language: settings.primary_language,
      });
    }

    return { map: merged.map, primary: merged.primary };
  }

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
      const mine = items.filter((item) => item.combo_slot_id === slot.id);
      const active = mine.filter(
        (item) => item.item_status === 'active',
      ).length;

      /* E6: a v2 slot needs >= 1 active choice; a `fixed` one needs every included choice active */
      if (slot.mode !== null) {
        const brokenFixed =
          slot.mode === 'fixed' &&
          (slot.included ?? []).some(
            (entry) =>
              !mine.some(
                (item) =>
                  item.choice_id === entry.choice_id &&
                  item.item_status === 'active',
              ),
          );

        if (active < 1 || brokenFixed) {
          throw new UnprocessableEntityException({
            code: 'EMPTY_COMBO_SLOT',
            message:
              'Every slot needs an active choice, and a fixed slot needs all its included choices active.',
            slot_id: slot.id,
            slot_name: slot.name,
            active_items: active,
            min_select: slot.min_select,
          });
        }

        continue;
      }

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
    settings: MenuSettings,
  ): Promise<void> {
    const mode = slot.mode ?? null;
    const included = slot.included ?? [];
    const maxExtra = mode === 'extra' ? (slot.max_extra ?? 0) : 0;
    let min = slot.min_select ?? 1;
    let max = slot.max_select ?? Math.max(min, 1);

    if (mode === null) {
      this.assertRange(min, max);
    } else {
      const bounds = storedBounds(mode, included, maxExtra);

      min = bounds.min;
      max = Math.max(bounds.max, 1);
    }

    const names = this.requiredNames(settings, {}, slot.name, slot.names, 120);
    const slotId = await this.repository.insertSlot(trx, {
      combo_id: comboId,
      name: names.primary,
      names: names.map,
      min_select: min,
      max_select: max,
      sort_order: slot.sort_order ?? index,
      mode,
      included: JSON.stringify(mode === null ? [] : included),
      max_extra: maxExtra,
    });

    await this.insertSlotItems(trx, slotId, branchId, slot.items ?? []);
    await this.validateSlot(trx, slotId, slot.max_extra);
  }

  private async insertSlotItems(
    trx: Knex.Transaction,
    slotId: string,
    branchId: string | null,
    items: ComboSlotItemDto[],
  ): Promise<void> {
    if (items.length === 0) return;

    const ids = [...new Set(items.map((item) => item.item_id))];
    const choiceIds = items.map((item) => item.choice_id ?? item.item_id);

    if (new Set(choiceIds).size !== choiceIds.length) {
      throw new UnprocessableEntityException({
        code: 'DUPLICATE_SLOT_ITEM',
        message: 'A choice is listed twice in the slot.',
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
          choice_id: item.choice_id ?? item.item_id,
          preset_modifiers: JSON.stringify(item.preset_modifiers ?? []),
          extra_price:
            item.extra_price === undefined || item.extra_price === null
              ? null
              : new Decimal(item.extra_price).toFixed(4),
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

  /*
   * E6: MNU_COMBO_SLOT_INVALID. Runs after every write on a slot, inside the
   * transaction, so a bad slot rolls the whole change back.
   */
  private async validateSlot(
    trx: Knex.Transaction,
    slotId: string,
    maxExtraOverride?: number,
  ): Promise<void> {
    const [slot] = await trx('mnu_combo_slots')
      .withSchema('app')
      .where({ id: slotId })
      .select<
        {
          mode: 'fixed' | 'swap' | 'extra' | null;
          included: { choice_id: string; quantity: number }[];
          max_extra: number;
        }[]
      >('mode', 'included', 'max_extra');
    const rows = await this.repository.listSlotItems(trx, [slotId]);
    const choices: ChoiceLite[] = rows.map((row) => ({
      choice_id: row.choice_id,
      item_id: row.item_id,
      price_delta: row.price_delta,
      extra_price: row.extra_price,
      preset_modifiers: row.preset_modifiers ?? [],
    }));
    const links = await this.repository.listModifierLinks(
      trx,
      choices.map((c) => c.item_id),
    );
    const refs = await this.repository.listGroupsAndOptions(trx, [
      ...new Set(links.map((l) => l.modifier_group_id)),
    ]);
    const presetCheck = (choice: ChoiceLite): SlotIssue[] => {
      const issues: SlotIssue[] = [];
      const perGroup = new Map<string, number>();

      for (const preset of choice.preset_modifiers) {
        const linked = links.some(
          (l) =>
            l.item_id === choice.item_id &&
            l.modifier_group_id === preset.group_id,
        );
        const option = refs.options.find(
          (o) =>
            o.id === preset.option_id &&
            o.modifier_group_id === preset.group_id,
        );

        if (!linked) {
          issues.push({
            code: 'preset_unknown_group',
            choice_id: choice.choice_id,
            group_id: preset.group_id,
          });
          continue;
        }

        if (!option) {
          issues.push({
            code: 'preset_unknown_option',
            choice_id: choice.choice_id,
            option_id: preset.option_id,
          });
          continue;
        }

        perGroup.set(preset.group_id, (perGroup.get(preset.group_id) ?? 0) + 1);
      }

      for (const [groupId, count] of perGroup) {
        const group = refs.groups.find((g) => g.id === groupId);

        if (group && count > group.max_select) {
          issues.push({
            code: 'preset_over_max',
            choice_id: choice.choice_id,
            group_id: groupId,
            max: group.max_select,
          });
        }
      }

      return issues;
    };
    const issues = checkV2Slot(
      {
        mode: slot?.mode ?? null,
        included: slot?.included ?? [],
        max_extra: maxExtraOverride ?? slot?.max_extra ?? 0,
      },
      choices,
      presetCheck,
    );

    if (issues.length > 0) {
      throw new UnprocessableEntityException({
        code: 'MNU_COMBO_SLOT_INVALID',
        message: 'The meal slot is not valid.',
        slot_id: slotId,
        details: issues,
      });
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
    const ids = combos.map((combo) => combo.id);
    const settings = await this.locale.settings();
    const currencyRows = await this.configRepository.listCurrencyPrices(
      ids,
      'combo',
    );
    const barcodes = await this.repository.listBarcodes(ids);

    return combos.map((combo) => ({
      ...combo,
      base_currency: settings.base_currency,
      currency_prices: Object.fromEntries(
        currencyRows
          .filter((row) => row.item_id === combo.id)
          .map((row) => [row.currency_code, row.price]),
      ),
      barcodes: barcodes.filter((row) => row.combo_id === combo.id),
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
