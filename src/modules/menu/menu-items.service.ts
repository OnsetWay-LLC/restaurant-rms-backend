import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { ReadStream } from 'node:fs';

import {
  AddBarcodeDto,
  CreateItemDto,
  ListItemsQueryDto,
  UpdateItemDto,
} from './dto/item.dto';
import { ReorderDto } from './dto/category.dto';

import {
  openMenuImage,
  removeMenuImage,
  saveMenuImage,
} from './menu-image-storage';
import { MenuModifiersService } from './menu-modifiers.service';
import { MenuRepository } from './menu.repository';
import type {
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

function amount(value: number | string | null | undefined): string | null {
  return value === null || value === undefined
    ? null
    : new Decimal(value).toFixed(4);
}

/*
 * FR-MNU-001 / 010 / 011 / 012 — menu items.
 * Project decision: one `name` (CLAUDE.md), edits are live.
 */
@Injectable()
export class MenuItemsService {
  constructor(
    private readonly repository: MenuRepository,
    private readonly modifiersService: MenuModifiersService,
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

    return {
      ...view,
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

    const id = await this.insertOrConflict(() =>
      this.repository.insertItem(this.repository.knex, {
        name: dto.name.trim(),
        description: dto.description?.trim() || null,
        category_id: category.id,
        branch_id: branchId,
        sku: dto.sku?.trim() || null,
        ...values,
        default_tax_group_code: dto.default_tax_group_code?.trim() || null,
        status,
        sort_order: dto.sort_order ?? 0,
        is_featured: dto.is_featured ?? false,
        badge_label: dto.badge_label?.trim() || null,
        archived_at: status === 'archived' ? new Date() : null,
        created_by: actorUserId,
      }),
    );

    return this.detail(
      id,
      await this.similarWarning(dto.name, category.id, id),
    );
  }

  async update(
    id: string,
    dto: UpdateItemDto,
    actorUserId: string,
  ): Promise<MenuItemDetail> {
    const item = await this.loadItem(id);
    const data: Record<string, unknown> = {};

    if (dto.name !== undefined) data.name = dto.name.trim();
    if (dto.description !== undefined)
      data.description = dto.description?.trim() || null;
    if (dto.sku !== undefined) data.sku = dto.sku?.trim() || null;
    if (dto.default_tax_group_code !== undefined)
      data.default_tax_group_code = dto.default_tax_group_code?.trim() || null;
    if (dto.sort_order !== undefined) data.sort_order = dto.sort_order;
    if (dto.is_featured !== undefined) data.is_featured = dto.is_featured;
    if (dto.badge_label !== undefined)
      data.badge_label = dto.badge_label?.trim() || null;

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

    if (Object.keys(data).length === 0) {
      throw new UnprocessableEntityException({
        code: 'NOTHING_TO_UPDATE',
        message: 'At least one field is required.',
      });
    }

    await this.insertOrConflict(async () => {
      await this.repository.updateItem(this.repository.knex, id, {
        ...data,
        updated_by: actorUserId,
      });

      return id;
    });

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

    const saved = await saveMenuImage(file);

    await this.repository.updateItem(this.repository.knex, id, {
      image_path: saved.path,
      image_mime: saved.mime,
      updated_by: actorUserId,
    });
    await removeMenuImage(item.image_path);

    return this.detail(id);
  }

  async removeImage(id: string, actorUserId: string): Promise<MenuItemDetail> {
    const item = await this.loadItem(id);

    await this.repository.updateItem(this.repository.knex, id, {
      image_path: null,
      image_mime: null,
      updated_by: actorUserId,
    });
    await removeMenuImage(item.image_path);

    return this.detail(id);
  }

  async openImage(id: string): Promise<{ stream: ReadStream; mime: string }> {
    const item = await this.loadItem(id);
    const stream = item.image_path
      ? await openMenuImage(item.image_path)
      : null;

    if (!stream || !item.image_mime) {
      throw new NotFoundException({
        code: 'IMAGE_NOT_FOUND',
        message: 'The item has no image.',
      });
    }

    return { stream, mime: item.image_mime };
  }

  /* ------------------------------ barcodes ------------------------ */

  async addBarcode(
    id: string,
    dto: AddBarcodeDto,
    actorUserId: string,
  ): Promise<MenuItemDetail> {
    await this.loadItem(id);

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

  /* ------------------------------ helpers ------------------------- */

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
