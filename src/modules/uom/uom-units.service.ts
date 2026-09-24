import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import { randomUUID } from 'node:crypto';

import type { CreateUomUnitDto } from './dto/create-uom-unit.dto';
import type { ListUomUnitsQueryDto } from './dto/list-uom-units-query.dto';
import type { UpdateUomUnitDto } from './dto/update-uom-unit.dto';

import { UomCategoriesRepository } from './uom-categories.repository';
import { UomUnitsRepository } from './uom-units.repository';

import type { UomUnit, UomUnitListResult } from './uom-units.types';

@Injectable()
export class UomUnitsService {
  constructor(
    private readonly uomUnitsRepository: UomUnitsRepository,
    private readonly uomCategoriesRepository: UomCategoriesRepository,
  ) {}

  async getUnits(query: ListUomUnitsQueryDto): Promise<UomUnitListResult> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    const offset = (page - 1) * limit;

    const [items, total] = await Promise.all([
      this.uomUnitsRepository.findAll({
        category_id: query.category_id,
        is_active: query.is_active,
        limit,
        offset,
      }),

      this.uomUnitsRepository.count({
        category_id: query.category_id,
        is_active: query.is_active,
      }),
    ]);

    return {
      items,
      total,
      page,
      limit,
    };
  }

  async getUnitById(id: string): Promise<UomUnit> {
    const unit = await this.uomUnitsRepository.findById(id);

    if (!unit) {
      throw new NotFoundException({
        code: 'UNIT_NOT_FOUND',
        message: 'UOM unit was not found.',
      });
    }

    return unit;
  }

  async createUnit(dto: CreateUomUnitDto): Promise<UomUnit> {
    /*
     * BR-UOM-02:
     * Conversion factor must be strictly greater than zero.
     */
    if (dto.factor_to_category_base <= 0) {
      throw new UnprocessableEntityException({
        code: 'INVALID_FACTOR',
        message: 'factor_to_category_base must be greater than zero.',
      });
    }

    /*
     * Category must exist.
     */
    const category = await this.uomCategoriesRepository.findById(
      dto.category_id,
    );

    if (!category) {
      throw new NotFoundException({
        code: 'UOM_CATEGORY_NOT_FOUND',
        message: 'UOM category was not found.',
      });
    }

    /*
     * FR-UOM-002:
     * New units cannot be created inside an inactive category.
     */
    if (!category.is_active) {
      throw new UnprocessableEntityException({
        code: 'CATEGORY_INACTIVE',
        message: 'Cannot create a unit inside an inactive category.',
      });
    }

    const code = dto.code.trim().toUpperCase();

    /*
     * Code uniqueness is scoped to category.
     */
    const existingUnit = await this.uomUnitsRepository.findByCode(
      category.id,
      code,
    );

    if (existingUnit) {
      throw new ConflictException({
        code: 'UNIT_CODE_DUPLICATE',
        message: 'UOM unit code already exists in this category.',
      });
    }

    return this.uomUnitsRepository.create({
      id: randomUUID(),

      category_id: category.id,

      code,
      name: dto.name.trim(),
      symbol: dto.symbol.trim(),

      factor_to_category_base: dto.factor_to_category_base,

      decimal_places: dto.decimal_places ?? 2,

      allow_fractional: dto.allow_fractional ?? true,

      is_system_defined: false,
      is_active: true,
    });
  }

  async updateUnit(id: string, dto: UpdateUomUnitDto): Promise<UomUnit> {
    /*
     * PATCH must include at least one supported field.
     */
    if (
      dto.name === undefined &&
      dto.symbol === undefined &&
      dto.decimal_places === undefined &&
      dto.allow_fractional === undefined &&
      dto.is_active === undefined
    ) {
      throw new BadRequestException({
        code: 'UOM_UNIT_UPDATE_EMPTY',
        message: 'At least one field must be provided.',
      });
    }

    const unit = await this.getUnitById(id);

    /*
     * System units are read-only for restaurant users.
     */
    if (unit.is_system_defined) {
      throw new ForbiddenException({
        code: 'SYSTEM_UNIT_READONLY',
        message: 'System-defined UOM units cannot be modified.',
      });
    }

    const updatedUnit = await this.uomUnitsRepository.update(id, {
      ...(dto.name !== undefined
        ? {
            name: dto.name.trim(),
          }
        : {}),

      ...(dto.symbol !== undefined
        ? {
            symbol: dto.symbol.trim(),
          }
        : {}),

      ...(dto.decimal_places !== undefined
        ? {
            decimal_places: dto.decimal_places,
          }
        : {}),

      ...(dto.allow_fractional !== undefined
        ? {
            allow_fractional: dto.allow_fractional,
          }
        : {}),

      ...(dto.is_active !== undefined
        ? {
            is_active: dto.is_active,
          }
        : {}),

      updated_at: new Date(),
    });

    if (!updatedUnit) {
      throw new NotFoundException({
        code: 'UNIT_NOT_FOUND',
        message: 'UOM unit was not found.',
      });
    }

    return updatedUnit;
  }
}
