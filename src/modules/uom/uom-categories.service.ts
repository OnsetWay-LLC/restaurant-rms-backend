import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import { randomUUID } from 'node:crypto';

import type { CreateUomCategoryDto } from './dto/create-uom-category.dto';
import type { ListUomCategoriesQueryDto } from './dto/list-uom-categories-query.dto';
import type { UpdateUomCategoryDto } from './dto/update-uom-category.dto';

import { UomCategoriesRepository } from './uom-categories.repository';

import type {
  UomCategory,
  UomCategoryListResult,
  UomDimension,
} from './uom-categories.types';

const ALLOWED_DIMENSIONS: readonly UomDimension[] = [
  'weight',
  'volume',
  'count',
  'length',
  'area',
  'time',
  'other',
];

@Injectable()
export class UomCategoriesService {
  constructor(
    private readonly uomCategoriesRepository: UomCategoriesRepository,
  ) {}

  async getCategories(
    query: ListUomCategoriesQueryDto,
  ): Promise<UomCategoryListResult> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    const offset = (page - 1) * limit;

    const [items, total] = await Promise.all([
      this.uomCategoriesRepository.findAll({
        dimension: query.dimension,
        limit,
        offset,
      }),

      this.uomCategoriesRepository.count({
        dimension: query.dimension,
      }),
    ]);

    return {
      items,
      total,
      page,
      limit,
    };
  }

  async getCategoryById(id: string): Promise<UomCategory> {
    const category = await this.uomCategoriesRepository.findById(id);

    if (!category) {
      throw new NotFoundException({
        code: 'UOM_CATEGORY_NOT_FOUND',
        message: 'UOM category was not found.',
      });
    }

    return category;
  }

  async createCategory(dto: CreateUomCategoryDto): Promise<UomCategory> {
    const code = dto.code.trim().toUpperCase();
    const name = dto.name.trim();

    /*
     * Validate dimension according to FR-UOM-001.
     */
    if (!ALLOWED_DIMENSIONS.includes(dto.dimension as UomDimension)) {
      throw new UnprocessableEntityException({
        code: 'INVALID_DIMENSION',
        message: 'Invalid UOM category dimension.',
      });
    }

    const dimension = dto.dimension as UomDimension;

    /*
     * Prevent duplicate category code.
     */
    const existingCode = await this.uomCategoriesRepository.findByCode(code);

    if (existingCode) {
      throw new ConflictException({
        code: 'UOM_CATEGORY_CODE_DUPLICATE',
        message: 'UOM category code already exists.',
      });
    }

    /*
     * Prevent duplicate category name.
     * Name comparison is case-insensitive.
     */
    const existingName = await this.uomCategoriesRepository.findByName(name);

    if (existingName) {
      throw new ConflictException({
        code: 'CATEGORY_NAME_DUPLICATE',
        message: 'UOM category name already exists.',
      });
    }

    /*
     * Categories created through this Restaurant API
     * are always custom categories.
     *
     * System categories are created through seed/setup.
     */
    return this.uomCategoriesRepository.create({
      id: randomUUID(),

      code,
      name,
      dimension,

      is_system_defined: false,
      is_active: true,
    });
  }

  async updateCategory(
    id: string,
    dto: UpdateUomCategoryDto,
  ): Promise<UomCategory> {
    /*
     * PATCH must contain at least one supported field.
     */
    if (dto.name === undefined && dto.is_active === undefined) {
      throw new BadRequestException({
        code: 'UOM_CATEGORY_UPDATE_EMPTY',
        message: 'At least one field must be provided.',
      });
    }

    const category = await this.getCategoryById(id);

    /*
     * System-defined categories:
     * WEIGHT / VOLUME / COUNT
     *
     * They are not configurable through the Restaurant API.
     */
    if (category.is_system_defined) {
      throw new ConflictException({
        code: 'SYSTEM_CATEGORY_READONLY',
        message: 'System-defined UOM categories cannot be modified.',
      });
    }

    /*
     * Validate duplicate name only when name is being changed.
     */
    if (dto.name !== undefined) {
      const name = dto.name.trim();

      const existingName = await this.uomCategoriesRepository.findByName(name);

      if (existingName && existingName.id !== category.id) {
        throw new ConflictException({
          code: 'CATEGORY_NAME_DUPLICATE',
          message: 'UOM category name already exists.',
        });
      }
    }

    const updatedCategory = await this.uomCategoriesRepository.update(id, {
      ...(dto.name !== undefined
        ? {
            name: dto.name.trim(),
          }
        : {}),

      ...(dto.is_active !== undefined
        ? {
            is_active: dto.is_active,
          }
        : {}),

      updated_at: new Date(),
    });

    if (!updatedCategory) {
      throw new NotFoundException({
        code: 'UOM_CATEGORY_NOT_FOUND',
        message: 'UOM category was not found.',
      });
    }

    return updatedCategory;
  }
}
