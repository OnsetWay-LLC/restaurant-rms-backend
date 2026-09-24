import {
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import type { SetItemDensityDto } from './dto/set-item-density.dto';

import { UomItemDensityRepository } from './uom-item-density.repository';

import { UomUnitsService } from './uom-units.service';

import type {
  SetUomItemDensityResult,
  UomItemDensity,
} from './uom-item-density.types';

@Injectable()
export class UomItemDensityService {
  constructor(
    private readonly uomItemDensityRepository: UomItemDensityRepository,
    private readonly uomUnitsService: UomUnitsService,
  ) {}

  async getDensity(itemId: string): Promise<UomItemDensity> {
    const itemExists = await this.uomItemDensityRepository.itemExists(itemId);

    if (!itemExists) {
      throw new NotFoundException({
        code: 'ITEM_NOT_FOUND',
        message: 'Inventory item was not found.',
      });
    }

    const density = await this.uomItemDensityRepository.findCurrent(itemId);

    if (!density) {
      throw new NotFoundException({
        code: 'DENSITY_NOT_DEFINED',
        message: 'Density is not defined for this item.',
      });
    }

    return density;
  }

  async getDensityForConversion(
    itemId: string,
  ): Promise<UomItemDensity | undefined> {
    return this.uomItemDensityRepository.findCurrent(itemId);
  }

  getUnitCategoryCode(unitId: string): Promise<string | undefined> {
    return this.uomItemDensityRepository.getUnitCategoryCode(unitId);
  }

  async setDensity(
    itemId: string,
    dto: SetItemDensityDto,
  ): Promise<SetUomItemDensityResult> {
    if (dto.density_value <= 0) {
      throw new UnprocessableEntityException({
        code: 'INVALID_DENSITY_VALUE',
        message: 'Density value must be greater than zero.',
      });
    }

    const itemExists = await this.uomItemDensityRepository.itemExists(itemId);

    if (!itemExists) {
      throw new NotFoundException({
        code: 'ITEM_NOT_FOUND',
        message: 'Inventory item was not found.',
      });
    }

    const [massUnit, volumeUnit] = await Promise.all([
      this.uomUnitsService.getUnitById(dto.mass_unit_id),

      this.uomUnitsService.getUnitById(dto.volume_unit_id),
    ]);

    if (!massUnit.is_active || !volumeUnit.is_active) {
      throw new UnprocessableEntityException({
        code: 'UNIT_INACTIVE',
        message: 'Density units must be active.',
      });
    }

    const [massCategory, volumeCategory] = await Promise.all([
      this.getUnitCategoryCode(massUnit.id),

      this.getUnitCategoryCode(volumeUnit.id),
    ]);

    if (massCategory !== 'WEIGHT' || volumeCategory !== 'VOLUME') {
      throw new UnprocessableEntityException({
        code: 'DENSITY_NOT_APPLICABLE',
        message:
          'Density must use a Weight unit as mass unit and a Volume unit as volume unit.',
      });
    }

    const result = await this.uomItemDensityRepository.saveDensity(itemId, {
      density_value: dto.density_value,

      mass_unit_id: massUnit.id,

      volume_unit_id: volumeUnit.id,

      source: dto.source ?? 'manual',
    });

    return {
      density: result.density,

      created_new_version: result.createdNewVersion,
    };
  }
}
