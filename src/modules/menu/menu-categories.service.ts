import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import {
  CreateCategoryDto,
  ReorderDto,
  UpdateCategoryDto,
} from './dto/category.dto';

import { TaxGroupLookupService } from '../tax/tax-group-lookup.service';

import { MenuRepository } from './menu.repository';
import type { MenuCategory, MenuCategoryNode } from './menu.types';

/*
 * FR-MNU-002 / 012 — categories up to three levels (BR-MNU-03).
 * A child belongs to the same branch as a branch-only parent.
 */
@Injectable()
export class MenuCategoriesService {
  constructor(
    private readonly repository: MenuRepository,
    private readonly taxGroups: TaxGroupLookupService,
  ) {}

  async tree(
    branchId: string | undefined,
    includeInactive: boolean,
  ): Promise<MenuCategoryNode[]> {
    const rows = await this.repository.listCategories(includeInactive);
    const visible = branchId
      ? rows.filter(
          (row) => row.branch_id === null || row.branch_id === branchId,
        )
      : rows;
    const nodes = new Map<string, MenuCategoryNode>(
      visible.map((row) => [row.id, { ...row, children: [] }]),
    );
    const roots: MenuCategoryNode[] = [];

    for (const node of nodes.values()) {
      const parent = node.parent_category_id
        ? nodes.get(node.parent_category_id)
        : undefined;

      if (parent) parent.children.push(node);
      else if (!node.parent_category_id) roots.push(node);
    }

    return roots;
  }

  async get(id: string): Promise<MenuCategory> {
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

  async create(
    dto: CreateCategoryDto,
    actorUserId: string,
  ): Promise<MenuCategory> {
    let level = 1;
    let branchId = dto.branch_id ?? null;

    if (branchId && !(await this.repository.branchExists(branchId))) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch was not found.',
      });
    }

    if (dto.parent_category_id) {
      const parent = await this.get(dto.parent_category_id);

      if (parent.status !== 'active') {
        throw new UnprocessableEntityException({
          code: 'PARENT_CATEGORY_INACTIVE',
          message: 'The parent category is inactive.',
        });
      }

      if (parent.level >= 3) {
        throw new UnprocessableEntityException({
          code: 'MAX_CATEGORY_DEPTH_EXCEEDED',
          message: 'Categories go three levels deep at most.',
        });
      }

      if (parent.branch_id && branchId && parent.branch_id !== branchId) {
        throw new UnprocessableEntityException({
          code: 'CATEGORY_BRANCH_MISMATCH',
          message: 'A sub-category belongs to the branch of its parent.',
        });
      }

      level = parent.level + 1;
      branchId = parent.branch_id ?? branchId;
    }

    const taxGroupCode =
      (await this.taxGroups.normalize(dto.tax_group_code)) ?? null;

    const id = await this.repository.insertCategory({
      name: dto.name.trim(),
      parent_category_id: dto.parent_category_id ?? null,
      branch_id: branchId,
      level,
      sort_order: dto.sort_order ?? 0,
      tax_group_code: taxGroupCode,
      created_by: actorUserId,
    });

    return this.get(id);
  }

  async update(
    id: string,
    dto: UpdateCategoryDto,
    actorUserId: string,
  ): Promise<MenuCategory> {
    const category = await this.get(id);
    const data: Record<string, unknown> = {};

    if (dto.name !== undefined) data.name = dto.name.trim();
    if (dto.sort_order !== undefined) data.sort_order = dto.sort_order;
    if (dto.tax_group_code !== undefined)
      data.tax_group_code = await this.taxGroups.normalize(dto.tax_group_code);

    if (dto.status !== undefined && dto.status !== category.status) {
      if (dto.status === 'active' && category.parent_category_id) {
        const parent = await this.get(category.parent_category_id);

        if (parent.status !== 'active') {
          throw new UnprocessableEntityException({
            code: 'PARENT_CATEGORY_INACTIVE',
            message: 'Activate the parent category first.',
          });
        }
      }

      data.status = dto.status;
    }

    if (Object.keys(data).length === 0) {
      throw new UnprocessableEntityException({
        code: 'NOTHING_TO_UPDATE',
        message: 'At least one field is required.',
      });
    }

    await this.repository.updateCategory(this.repository.knex, id, {
      ...data,
      updated_by: actorUserId,
    });

    return this.get(id);
  }

  /*
   * One request for a whole drag-and-drop reorder.
   */
  async reorder(
    dto: ReorderDto,
    actorUserId: string,
  ): Promise<{ updated: number }> {
    await this.repository.knex.transaction(async (trx) => {
      for (const entry of dto.items) {
        if (!(await this.repository.findCategory(trx, entry.id))) {
          throw new NotFoundException({
            code: 'CATEGORY_NOT_FOUND',
            message: 'Menu category was not found.',
            id: entry.id,
          });
        }

        await this.repository.updateCategory(trx, entry.id, {
          sort_order: entry.sort_order,
          updated_by: actorUserId,
        });
      }
    });

    return { updated: dto.items.length };
  }

  /*
   * Only an empty category is deleted; otherwise deactivate it.
   */
  async remove(id: string): Promise<void> {
    await this.get(id);

    const usage = await this.repository.countCategoryChildren(id);

    if (usage.children > 0 || usage.items > 0) {
      throw new ConflictException({
        code: 'CATEGORY_IN_USE',
        message:
          'The category has sub-categories or items; deactivate it instead.',
        ...usage,
      });
    }

    await this.repository.deleteCategory(id);
  }
}
