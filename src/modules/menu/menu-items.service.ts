import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import {
  AddBarcodeDto,
  CreateItemDto,
  ListItemsQueryDto,
  UpdateItemDto,
  UpdateItemImageDto,
} from './dto/item.dto';
import { ReorderDto } from './dto/category.dto';

import { TaxGroupLookupService } from '../tax/tax-group-lookup.service';

import { MenuCombosRepository } from './menu-combos.repository';
import { MenuConfigRepository } from './menu-config.repository';
import { SALES_CHANNELS } from './menu-config.types';
import { normalizeChannels } from './menu-extras.helpers';
import { removeMenuImage, saveMenuImage } from './menu-image-storage';
import {
  makeVariants,
  parseEdit,
  readOriginal,
  removeOriginal,
  removeVariants,
  saveOriginal,
} from './menu-image-processing';
import { MenuLocaleService } from './menu-locale.service';
import { logBasePriceChange } from './menu-price-log';
import type { MenuSettings } from './menu-locale.service';
import { MenuModifiersService } from './menu-modifiers.service';
import { MenuRepository } from './menu.repository';
import type {
  ItemImage,
  ItemImageRow,
  MenuItem,
  MenuItemDetail,
  MenuItemView,
  UploadedImage,
} from './menu.types';

function isUniqueViolation(error: unknown, constraint?: string): boolean {
  if (typeof error !== 'object' || error === null) return false;

  const pg = error as { code?: unknown; constraint?: unknown };

  return pg.code === '23505' && (!constraint || pg.constraint === constraint);
}

const MAX_GALLERY_IMAGES = 10;

/* E11: the shown image + the optional original, as multer gives them */
export interface UploadedImageFiles {
  file?: UploadedImage[];
  original?: UploadedImage[];
}

interface StoredImage {
  saved: { path: string; mime: string };
  original: { path: string; mime: string } | null;
  processed: Awaited<ReturnType<typeof makeVariants>>;
}

function amount(value: number | string | null | undefined): string | null {
  return value === null || value === undefined
    ? null
    : new Decimal(value).toFixed(4);
}

/*
 * FR-MNU-001 / 010 / 011 / 012 — menu items. Edits are live.
 * 0.1 (2026-10-20): names / descriptions in the menu languages; `name`
 * = the first language. 0.2: currency_prices for the other branch
 * currencies, required for an active fixed-price item.
 */
@Injectable()
export class MenuItemsService {
  constructor(
    private readonly repository: MenuRepository,
    private readonly modifiersService: MenuModifiersService,
    private readonly taxGroups: TaxGroupLookupService,
    private readonly configRepository: MenuConfigRepository,
    private readonly locale: MenuLocaleService,
    private readonly combosRepository: MenuCombosRepository,
  ) {}

  async list(query: ListItemsQueryDto): Promise<{
    items: MenuItemView[];
    total: number;
    page: number;
    limit: number;
  }> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const { items, total } = await this.repository.listItems({
      category_id: query.category_id,
      branch_id: query.branch_id,
      status: query.status,
      search: query.search?.trim() || undefined,
      limit,
      offset: (page - 1) * limit,
    });

    return { items, total, page, limit };
  }

  async detail(id: string, warnings: string[] = []): Promise<MenuItemDetail> {
    const view = await this.repository.findItemView(id);

    if (!view) {
      throw new NotFoundException({
        code: 'ITEM_NOT_FOUND',
        message: 'Menu item was not found.',
      });
    }

    const settings = await this.locale.settings();

    return {
      ...view,
      base_currency: settings.base_currency,
      currency_prices: await this.configRepository.currencyPriceMap(id),
      images: await this.repository.listImages(id),
      barcodes: await this.repository.listBarcodes(id),
      modifier_groups: await this.modifiersService.groupsOfItem(id),
      warnings,
    };
  }

  async lookup(barcode: string): Promise<MenuItemDetail> {
    const itemId = await this.repository.findItemIdByBarcode(barcode.trim());

    if (!itemId) {
      throw new NotFoundException({
        code: 'BARCODE_NOT_FOUND',
        message: 'No menu item has this barcode.',
      });
    }

    return this.detail(itemId);
  }

  async create(
    dto: CreateItemDto,
    actorUserId: string,
  ): Promise<MenuItemDetail> {
    const category = await this.loadCategory(dto.category_id);
    const branchId = dto.branch_id ?? category.branch_id;

    if (dto.branch_id && !(await this.repository.branchExists(dto.branch_id))) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch was not found.',
      });
    }

    if (category.branch_id && branchId !== category.branch_id) {
      throw new UnprocessableEntityException({
        code: 'CATEGORY_BRANCH_MISMATCH',
        message: 'The category belongs to another branch.',
      });
    }

    const status = dto.status ?? 'draft';
    const values = this.priceValues({
      base_price: dto.base_price ?? 0,
      is_open_price: dto.is_open_price ?? false,
      min_amount: dto.min_amount ?? null,
      max_amount: dto.max_amount ?? null,
    });

    if (status === 'active' && category.status !== 'active') {
      throw new UnprocessableEntityException({
        code: 'CATEGORY_INACTIVE',
        message: 'An active item needs an active category.',
      });
    }

    const taxGroupCode =
      (await this.taxGroups.normalize(dto.default_tax_group_code)) ?? null;
    const settings = await this.locale.settings();
    const names = this.locale.mergeTranslations(
      settings,
      {},
      dto.name,
      dto.names,
      { field: 'names', required: true, maxLength: 150 },
    );

    if (!names?.primary) {
      throw new UnprocessableEntityException({
        code: 'PRIMARY_NAME_REQUIRED',
        message: `names is required in the first menu language (${settings.primary_language}).`,
        field: 'names',
        language: settings.primary_language,
      });
    }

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

    this.assertPricesComplete(
      settings,
      status,
      values.is_open_price as boolean,
      currencyPrices,
    );

    const id = await this.insertOrConflict(() =>
      this.repository.knex.transaction(async (trx) => {
        const newId = await this.repository.insertItem(trx, {
          name: names.primary,
          names: names.map,
          description: descriptions?.primary ?? null,
          descriptions: descriptions?.map ?? {},
          calories: dto.calories ?? null,
          allergens: dto.allergens ?? [],
          category_id: category.id,
          branch_id: branchId,
          sku: dto.sku?.trim() || null,
          ...values,
          default_tax_group_code: taxGroupCode,
          status,
          sort_order: dto.sort_order ?? 0,
          is_featured: dto.is_featured ?? false,
          badge_label: badges?.primary ?? null,
          badge_labels: badges?.map ?? {},
          channels,
          builder: dto.builder ?? null,
          builder_cover: dto.builder ? (dto.builder_cover ?? 'exploded') : null,
          archived_at: status === 'archived' ? new Date() : null,
          created_by: actorUserId,
        });

        await this.configRepository.saveCurrencyPrices(
          trx,
          newId,
          currencyPrices,
          actorUserId,
        );

        return newId;
      }),
    );

    return this.detail(
      id,
      await this.similarWarning(names.primary, category.id, id),
    );
  }

  async update(
    id: string,
    dto: UpdateItemDto,
    actorUserId: string,
  ): Promise<MenuItemDetail> {
    const item = await this.loadItem(id);
    const data: Record<string, unknown> = {};
    const settings = await this.locale.settings();
    const names = this.locale.mergeTranslations(
      settings,
      item.names,
      dto.name,
      dto.names,
      { field: 'names', required: true, maxLength: 150 },
    );
    const descriptions = this.locale.mergeTranslations(
      settings,
      item.descriptions,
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

    if (dto.calories !== undefined) data.calories = dto.calories;
    if (dto.allergens !== undefined) data.allergens = dto.allergens;
    if (dto.sku !== undefined) data.sku = dto.sku?.trim() || null;
    if (dto.default_tax_group_code !== undefined)
      data.default_tax_group_code = await this.taxGroups.normalize(
        dto.default_tax_group_code,
      );
    if (dto.sort_order !== undefined) data.sort_order = dto.sort_order;
    if (dto.is_featured !== undefined) data.is_featured = dto.is_featured;

    const badges = this.locale.mergeTranslations(
      settings,
      item.badge_labels,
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
    if (dto.builder !== undefined) data.builder = dto.builder;
    if (dto.builder_cover !== undefined) data.builder_cover = dto.builder_cover;

    /* E5: a builder item without a cover choice gets 'exploded'; a normal item has none */
    const finalBuilder =
      dto.builder !== undefined ? dto.builder : (item.builder ?? null);

    if (finalBuilder === null) {
      data.builder_cover = null;
    } else if (
      dto.builder_cover === undefined &&
      (item.builder_cover ?? null) === null
    ) {
      data.builder_cover = 'exploded';
    }

    const categoryId = dto.category_id ?? item.category_id;
    const category = await this.loadCategory(categoryId);

    if (dto.category_id !== undefined) {
      if (category.branch_id && item.branch_id !== category.branch_id) {
        throw new UnprocessableEntityException({
          code: 'CATEGORY_BRANCH_MISMATCH',
          message: 'The category belongs to another branch.',
        });
      }

      data.category_id = categoryId;
    }

    if (
      dto.base_price !== undefined ||
      dto.is_open_price !== undefined ||
      dto.min_amount !== undefined ||
      dto.max_amount !== undefined
    ) {
      Object.assign(
        data,
        this.priceValues({
          base_price: dto.base_price ?? item.base_price,
          is_open_price: dto.is_open_price ?? item.is_open_price,
          min_amount: dto.min_amount ?? item.min_amount,
          max_amount: dto.max_amount ?? item.max_amount,
        }),
      );
    }

    const status = dto.status ?? item.status;

    if (dto.status !== undefined && dto.status !== item.status) {
      data.status = dto.status;
      data.archived_at = dto.status === 'archived' ? new Date() : null;
    }

    if (status === 'active' && category.status !== 'active') {
      throw new UnprocessableEntityException({
        code: 'CATEGORY_INACTIVE',
        message: 'An active item needs an active category.',
      });
    }

    const storedPrices = await this.configRepository.currencyPriceMap(id);
    const currencyPrices = this.locale.mergeCurrencyPrices(
      settings,
      storedPrices,
      dto.currency_prices,
    );
    const isOpenPrice =
      (data.is_open_price as boolean | undefined) ?? item.is_open_price;

    /*
     * Checked when the item becomes active, its prices change or it
     * stops being open-price (renaming an active item is never blocked).
     */
    if (
      (dto.status !== undefined && dto.status !== item.status) ||
      dto.currency_prices !== undefined ||
      (item.is_open_price && !isOpenPrice)
    ) {
      this.assertPricesComplete(settings, status, isOpenPrice, currencyPrices);
    }

    if (Object.keys(data).length === 0 && dto.currency_prices === undefined) {
      throw new UnprocessableEntityException({
        code: 'NOTHING_TO_UPDATE',
        message: 'At least one field is required.',
      });
    }

    await this.insertOrConflict(() =>
      this.repository.knex.transaction(async (trx) => {
        await this.repository.updateItem(trx, id, {
          ...data,
          updated_by: actorUserId,
        });

        if (
          typeof data.base_price === 'string' &&
          !new Decimal(data.base_price).equals(item.base_price)
        ) {
          await logBasePriceChange(trx, {
            entityType: 'item',
            id,
            oldPrice: item.base_price,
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
          );
        }

        return id;
      }),
    );

    const name = (data.name as string | undefined) ?? item.name;

    return this.detail(
      id,
      status === 'active'
        ? await this.similarWarning(name, categoryId, id)
        : [],
    );
  }

  async reorder(
    dto: ReorderDto,
    actorUserId: string,
  ): Promise<{ updated: number }> {
    await this.repository.knex.transaction(async (trx) => {
      for (const entry of dto.items) {
        if (!(await this.repository.findItem(trx, entry.id))) {
          throw new NotFoundException({
            code: 'ITEM_NOT_FOUND',
            message: 'Menu item was not found.',
            id: entry.id,
          });
        }

        await this.repository.updateItem(trx, entry.id, {
          sort_order: entry.sort_order,
          updated_by: actorUserId,
        });
      }
    });

    return { updated: dto.items.length };
  }

  /* ------------------------------ image --------------------------- */

  async setImage(
    id: string,
    file: UploadedImage | undefined,
    actorUserId: string,
  ): Promise<MenuItemDetail> {
    const item = await this.loadItem(id);

    if (!file) {
      throw new UnprocessableEntityException({
        code: 'IMAGE_REQUIRED',
        message: 'Send the image in the "file" field.',
      });
    }

    const stored = await this.storeImage(file, undefined);
    const old = (await this.repository.listImageRows(id)).find(
      (image) => image.is_primary,
    );

    /*
     * Replaces the primary image (2.2: the other gallery images stay).
     */
    try {
      await this.repository.knex.transaction(async (trx) => {
        if (old) {
          await this.repository.updateImage(
            trx,
            old.id,
            this.imageColumns(stored, null),
          );
        } else {
          await this.repository.insertImage(trx, {
            item_id: id,
            ...this.imageColumns(stored, null),
            is_primary: true,
            created_by: actorUserId,
          });
        }

        await this.syncPrimaryImage(trx, id, actorUserId);
      });
    } catch (error) {
      await this.discardStored(stored);
      throw error;
    }

    if (old) await this.discardRow(old);
    else await removeMenuImage(item.image_path);

    return this.detail(id);
  }

  async removeImage(id: string, actorUserId: string): Promise<MenuItemDetail> {
    const item = await this.loadItem(id);
    const primary = (await this.repository.listImages(id)).find(
      (image) => image.is_primary,
    );

    if (primary) return this.deleteImage(id, primary.id, actorUserId);

    await this.repository.updateItem(this.repository.knex, id, {
      image_path: null,
      image_mime: null,
      updated_by: actorUserId,
    });
    await removeMenuImage(item.image_path);

    return this.detail(id);
  }

  /* ------------------------------ 2.2 gallery --------------------- */

  async images(id: string): Promise<ItemImage[]> {
    await this.loadItem(id);

    return this.repository.listImages(id);
  }

  async addImage(
    id: string,
    files: UploadedImageFiles | undefined,
    editRaw: unknown,
    actorUserId: string,
  ): Promise<ItemImage[]> {
    await this.loadItem(id);

    const file = files?.file?.[0];

    if (!file) {
      throw new UnprocessableEntityException({
        code: 'IMAGE_REQUIRED',
        message: 'Send the image in the "file" field.',
      });
    }

    const edit = parseEdit(editRaw);
    const current = await this.repository.listImages(id);

    if (current.length >= MAX_GALLERY_IMAGES) {
      throw new UnprocessableEntityException({
        code: 'IMAGE_LIMIT_REACHED',
        message: `An item has ${MAX_GALLERY_IMAGES} images at most.`,
        max_images: MAX_GALLERY_IMAGES,
      });
    }

    const stored = await this.storeImage(file, files?.original?.[0]);

    try {
      await this.repository.knex.transaction(async (trx) => {
        await this.repository.insertImage(trx, {
          item_id: id,
          ...this.imageColumns(stored, edit),
          sort_order: current.length,
          is_primary: current.length === 0,
          created_by: actorUserId,
        });
        await this.syncPrimaryImage(trx, id, actorUserId);
      });
    } catch (error) {
      await this.discardStored(stored);
      throw error;
    }

    return this.repository.listImages(id);
  }

  /* E11.4: replace an image in its place (same id / sort_order / is_primary) */
  async replaceImage(
    id: string,
    imageId: string,
    files: UploadedImageFiles | undefined,
    editRaw: unknown,
    actorUserId: string,
  ): Promise<ItemImage[]> {
    const old = await this.loadImageRow(id, imageId);
    const file = files?.file?.[0];

    if (!file) {
      throw new UnprocessableEntityException({
        code: 'IMAGE_REQUIRED',
        message: 'Send the image in the "file" field.',
      });
    }

    const edit = parseEdit(editRaw);
    const stored = await this.storeImage(file, files?.original?.[0]);

    try {
      await this.repository.knex.transaction(async (trx) => {
        await this.repository.updateImage(
          trx,
          imageId,
          this.imageColumns(stored, edit),
        );
        await this.syncPrimaryImage(trx, id, actorUserId);
      });
    } catch (error) {
      await this.discardStored(stored);
      throw error;
    }

    await this.discardRow(old);

    return this.repository.listImages(id);
  }

  /* E11.1: the original, only for whoever has mnu.item.update (the controller checks) */
  async originalOf(
    id: string,
    imageId: string,
  ): Promise<{ buffer: Buffer; mime: string }> {
    const row = await this.loadImageRow(id, imageId);
    const buffer = row.original_path
      ? await readOriginal(row.original_path)
      : null;

    if (!buffer) {
      throw new NotFoundException({
        code: 'IMAGE_ORIGINAL_NOT_FOUND',
        message: 'This image has no original.',
      });
    }

    return { buffer, mime: row.original_mime ?? 'application/octet-stream' };
  }

  private async storeImage(
    file: UploadedImage,
    originalFile: UploadedImage | undefined,
  ): Promise<StoredImage> {
    const saved = await saveMenuImage(file);
    let original: { path: string; mime: string } | null = null;

    try {
      original = originalFile ? await saveOriginal(originalFile) : null;

      const processed = await makeVariants(file.buffer);

      return { saved, original, processed };
    } catch (error) {
      await removeMenuImage(saved.path);
      await removeOriginal(original?.path ?? null);
      throw error;
    }
  }

  private imageColumns(
    stored: StoredImage,
    edit: Record<string, unknown> | null,
  ): Record<string, unknown> {
    return {
      image_path: stored.saved.path,
      image_mime: stored.saved.mime,
      original_path: stored.original?.path ?? null,
      original_mime: stored.original?.mime ?? null,
      edit: edit ? JSON.stringify(edit) : null,
      width: stored.processed.width,
      height: stored.processed.height,
      variants: stored.processed.variants
        ? JSON.stringify(stored.processed.variants)
        : null,
    };
  }

  private async discardStored(stored: StoredImage): Promise<void> {
    await removeMenuImage(stored.saved.path);
    await removeOriginal(stored.original?.path ?? null);
    await removeVariants(stored.processed.variants);
  }

  /* delete the files of an image row: shown image, variants and original */
  private async discardRow(row: ItemImageRow): Promise<void> {
    await removeMenuImage(row.image_path);
    await removeOriginal(row.original_path);
    await removeVariants(row.variants_raw);
  }

  async updateImage(
    id: string,
    imageId: string,
    dto: UpdateItemImageDto,
    actorUserId: string,
  ): Promise<ItemImage[]> {
    const image = await this.loadImage(id, imageId);

    if (dto.is_primary === false && image.is_primary) {
      throw new UnprocessableEntityException({
        code: 'PRIMARY_IMAGE_REQUIRED',
        message: 'Make another image primary instead.',
      });
    }

    await this.repository.knex.transaction(async (trx) => {
      if (dto.is_primary && !image.is_primary) {
        await this.repository.clearPrimaryImage(trx, id);
        await this.repository.updateImage(trx, imageId, { is_primary: true });
      }

      if (dto.sort_order !== undefined) {
        await this.repository.updateImage(trx, imageId, {
          sort_order: dto.sort_order,
        });
      }

      await this.syncPrimaryImage(trx, id, actorUserId);
    });

    return this.repository.listImages(id);
  }

  /*
   * Deleting the primary image makes the next one primary.
   */
  async deleteImage(
    id: string,
    imageId: string,
    actorUserId: string,
  ): Promise<MenuItemDetail> {
    const image = await this.loadImageRow(id, imageId);

    await this.repository.knex.transaction(async (trx) => {
      await this.repository.deleteImage(trx, imageId);

      if (image.is_primary) {
        const [next] = await this.repository.listImages(id, trx);

        if (next) {
          await this.repository.updateImage(trx, next.id, { is_primary: true });
        }
      }

      await this.syncPrimaryImage(trx, id, actorUserId);
    });
    await this.discardRow(image);

    return this.detail(id);
  }

  private async loadImageRow(
    id: string,
    imageId: string,
  ): Promise<ItemImageRow> {
    await this.loadItem(id);

    const row = (await this.repository.listImageRows(id)).find(
      (r) => r.id === imageId,
    );

    if (!row) {
      throw new NotFoundException({
        code: 'IMAGE_NOT_FOUND',
        message: 'Image was not found on this item.',
      });
    }

    return row;
  }

  private async loadImage(id: string, imageId: string): Promise<ItemImage> {
    await this.loadItem(id);

    const image = (await this.repository.listImages(id)).find(
      (row) => row.id === imageId,
    );

    if (!image) {
      throw new NotFoundException({
        code: 'IMAGE_NOT_FOUND',
        message: 'Image was not found on this item.',
      });
    }

    return image;
  }

  /*
   * The item image (image_url everywhere) = the primary gallery image.
   */
  private async syncPrimaryImage(
    db: Knex.Transaction,
    id: string,
    actorUserId: string,
  ): Promise<void> {
    const primary = (await this.repository.listImageRows(id, db)).find(
      (image) => image.is_primary,
    );

    await this.repository.updateItem(db, id, {
      image_path: primary?.image_path ?? null,
      image_mime: primary?.image_mime ?? null,
      image_variants: primary?.variants_raw
        ? JSON.stringify(primary.variants_raw)
        : null,
      updated_by: actorUserId,
    });
  }

  /* ------------------------------ barcodes ------------------------ */

  async addBarcode(
    id: string,
    dto: AddBarcodeDto,
    actorUserId: string,
  ): Promise<MenuItemDetail> {
    await this.loadItem(id);

    /* 2.15 — unique across items and combos */
    if (await this.combosRepository.barcodeInUse(dto.barcode.trim())) {
      throw new ConflictException({
        code: 'DUPLICATE_BARCODE',
        message: 'This barcode is already used by an item or a combo.',
      });
    }

    try {
      await this.repository.knex.transaction(async (trx) => {
        if (dto.is_primary) await this.repository.clearPrimaryBarcode(trx, id);

        await this.repository.insertBarcode(trx, {
          item_id: id,
          barcode: dto.barcode.trim(),
          barcode_type: dto.barcode_type ?? 'ean13',
          is_primary: dto.is_primary ?? false,
          created_by: actorUserId,
        });
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException({
          code: 'DUPLICATE_BARCODE',
          message: 'This barcode is already used by an item.',
        });
      }
      throw error;
    }

    return this.detail(id);
  }

  async removeBarcode(id: string, barcodeId: string): Promise<MenuItemDetail> {
    await this.loadItem(id);

    if ((await this.repository.deleteBarcode(id, barcodeId)) === 0) {
      throw new NotFoundException({
        code: 'BARCODE_NOT_FOUND',
        message: 'Barcode was not found on this item.',
      });
    }

    return this.detail(id);
  }

  /*
   * 0.2 — PUT / DELETE /menu/items/:id/currency-prices/:currency.
   */
  async setCurrencyPrice(
    id: string,
    currency: string,
    price: number | null,
    actorUserId: string,
  ): Promise<MenuItemDetail> {
    const item = await this.loadItem(id);

    if (item.is_open_price && price !== null) {
      throw new UnprocessableEntityException({
        code: 'OPEN_PRICE_ITEM',
        message: 'An open price item has no currency prices.',
      });
    }

    const settings = await this.locale.settings();
    const prices = this.locale.mergeCurrencyPrices(
      settings,
      await this.configRepository.currencyPriceMap(id),
      { [currency]: price },
    );

    if (price === null) {
      this.assertPricesComplete(
        settings,
        item.status,
        item.is_open_price,
        prices,
      );
    }

    await this.repository.knex.transaction(async (trx) => {
      await this.configRepository.saveCurrencyPrices(
        trx,
        id,
        prices,
        actorUserId,
      );
    });

    return this.detail(id);
  }

  /* ------------------------------ helpers ------------------------- */

  private assertPricesComplete(
    settings: MenuSettings,
    status: string,
    isOpenPrice: boolean,
    prices: Record<string, string>,
  ): void {
    if (status === 'active' && !isOpenPrice) {
      this.locale.assertCurrencyPricesComplete(settings, prices);
    }
  }

  /*
   * BR-MNU-09 / FR-MNU-010: a fixed price > 0; an open price item has
   * min ≤ max (both > 0) and base_price 0.
   */
  private priceValues(input: {
    base_price: number | string;
    is_open_price: boolean;
    min_amount: number | string | null;
    max_amount: number | string | null;
  }): Record<string, unknown> {
    if (input.is_open_price) {
      if (input.min_amount === null || input.max_amount === null) {
        throw new UnprocessableEntityException({
          code: 'OPEN_PRICE_LIMITS_REQUIRED',
          message: 'An open price item needs min_amount and max_amount.',
        });
      }

      if (new Decimal(input.min_amount).greaterThan(input.max_amount)) {
        throw new UnprocessableEntityException({
          code: 'INVALID_PRICE_RANGE',
          message: 'min_amount must not be more than max_amount.',
        });
      }

      return {
        is_open_price: true,
        base_price: '0.0000',
        min_amount: amount(input.min_amount),
        max_amount: amount(input.max_amount),
      };
    }

    if (new Decimal(input.base_price).lessThanOrEqualTo(0)) {
      throw new UnprocessableEntityException({
        code: 'INVALID_PRICE',
        message: 'The price must be more than zero.',
      });
    }

    return {
      is_open_price: false,
      base_price: amount(input.base_price),
      min_amount: null,
      max_amount: null,
    };
  }

  private async similarWarning(
    name: string,
    categoryId: string,
    itemId: string,
  ): Promise<string[]> {
    return (await this.repository.findSimilarItem(name, categoryId, itemId))
      ? ['SIMILAR_NAME_EXISTS']
      : [];
  }

  private async insertOrConflict(run: () => Promise<string>): Promise<string> {
    try {
      return await run();
    } catch (error) {
      if (isUniqueViolation(error, 'uq_mnu_items_sku')) {
        throw new ConflictException({
          code: 'DUPLICATE_SKU',
          message: 'This SKU is already used by another item.',
        });
      }
      throw error;
    }
  }

  private async loadItem(id: string): Promise<MenuItem> {
    const item = await this.repository.findItem(this.repository.knex, id);

    if (!item) {
      throw new NotFoundException({
        code: 'ITEM_NOT_FOUND',
        message: 'Menu item was not found.',
      });
    }

    return item;
  }

  private async loadCategory(id: string) {
    const category = await this.repository.findCategory(
      this.repository.knex,
      id,
    );

    if (!category) {
      throw new NotFoundException({
        code: 'CATEGORY_NOT_FOUND',
        message: 'Menu category was not found.',
      });
    }

    return category;
  }
}
