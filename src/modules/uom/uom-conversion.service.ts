import {
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import Decimal from 'decimal.js';

import { UomItemDensityService } from './uom-item-density.service';
import { UomItemUnitsRepository } from './uom-item-units.repository';
import { UomUnitsService } from './uom-units.service';

import type {
  UomConversionInput,
  UomConversionResult,
} from './uom-conversion.types';

@Injectable()
export class UomConversionService {
  constructor(
    private readonly uomItemUnitsRepository: UomItemUnitsRepository,
    private readonly uomUnitsService: UomUnitsService,
    private readonly uomItemDensityService: UomItemDensityService,
  ) {}

  async convert(input: UomConversionInput): Promise<UomConversionResult> {
    const itemExists = await this.uomItemUnitsRepository.itemExists(
      input.item_id,
    );

    if (!itemExists) {
      throw new NotFoundException({
        code: 'ITEM_NOT_FOUND',
        message: 'Inventory item was not found.',
      });
    }

    const [fromUnit, toUnit] = await Promise.all([
      this.uomUnitsService.getUnitById(input.from_unit_id),

      this.uomUnitsService.getUnitById(input.to_unit_id),
    ]);

    const qtyInput = new Decimal(input.qty);

    /*
     * Same unit.
     */
    if (fromUnit.id === toUnit.id) {
      return {
        item_id: input.item_id,

        from_unit_code: fromUnit.code,

        to_unit_code: toUnit.code,

        qty_input: Number(qtyInput.toFixed(6)),

        qty_converted: Number(qtyInput.toFixed(6)),

        conversion_path: [fromUnit.code],
      };
    }

    /*
     * Same-category conversion.
     */
    if (fromUnit.category_id === toUnit.category_id) {
      const fromFactor = await this.resolveFactorToBase(
        input.item_id,
        fromUnit.id,
        fromUnit.category_id,
        fromUnit.factor_to_category_base,
      );

      const toFactor = await this.resolveFactorToBase(
        input.item_id,
        toUnit.id,
        toUnit.category_id,
        toUnit.factor_to_category_base,
      );

      const result = qtyInput
        .mul(fromFactor)
        .div(toFactor)
        .toDecimalPlaces(6, Decimal.ROUND_HALF_UP);

      return {
        item_id: input.item_id,

        from_unit_code: fromUnit.code,

        to_unit_code: toUnit.code,

        qty_input: Number(qtyInput.toFixed(6)),

        qty_converted: Number(result.toFixed(6)),

        conversion_path: [fromUnit.code, toUnit.code],
      };
    }

    /*
     * Cross-category:
     * Density may only bridge
     * WEIGHT <-> VOLUME.
     */
    const [fromCategory, toCategory] = await Promise.all([
      this.uomItemDensityService.getUnitCategoryCode(fromUnit.id),

      this.uomItemDensityService.getUnitCategoryCode(toUnit.id),
    ]);

    const isWeightVolume =
      (fromCategory === 'WEIGHT' && toCategory === 'VOLUME') ||
      (fromCategory === 'VOLUME' && toCategory === 'WEIGHT');

    if (!isWeightVolume) {
      throw new UnprocessableEntityException({
        code: 'DENSITY_NOT_APPLICABLE',
        message:
          'Density conversion is only applicable between Weight and Volume units.',
      });
    }

    const density = await this.uomItemDensityService.getDensityForConversion(
      input.item_id,
    );

    if (!density) {
      throw new UnprocessableEntityException({
        code: 'DENSITY_NOT_DEFINED',
        message: 'Density is not defined for this item.',
      });
    }

    const [densityMassUnit, densityVolumeUnit] = await Promise.all([
      this.uomUnitsService.getUnitById(density.mass_unit_id),

      this.uomUnitsService.getUnitById(density.volume_unit_id),
    ]);

    const densityValue = new Decimal(density.density_value);

    let result: Decimal;

    /*
     * VOLUME -> WEIGHT
     */
    if (fromCategory === 'VOLUME' && toCategory === 'WEIGHT') {
      /*
       * Source volume
       * -> canonical volume
       * -> density volume unit
       */
      const canonicalVolume = qtyInput.mul(fromUnit.factor_to_category_base);

      const quantityInDensityVolume = canonicalVolume.div(
        densityVolumeUnit.factor_to_category_base,
      );

      /*
       * volume * density
       * = mass in configured mass unit.
       */
      const massInDensityUnit = quantityInDensityVolume.mul(densityValue);

      /*
       * configured mass
       * -> canonical mass
       * -> target mass.
       */
      const canonicalMass = massInDensityUnit.mul(
        densityMassUnit.factor_to_category_base,
      );

      result = canonicalMass.div(toUnit.factor_to_category_base);
    } else {
      /*
       * WEIGHT -> VOLUME
       */
      const canonicalMass = qtyInput.mul(fromUnit.factor_to_category_base);

      const massInDensityUnit = canonicalMass.div(
        densityMassUnit.factor_to_category_base,
      );

      const volumeInDensityUnit = massInDensityUnit.div(densityValue);

      const canonicalVolume = volumeInDensityUnit.mul(
        densityVolumeUnit.factor_to_category_base,
      );

      result = canonicalVolume.div(toUnit.factor_to_category_base);
    }

    const finalQty = result.toDecimalPlaces(6, Decimal.ROUND_HALF_UP);

    return {
      item_id: input.item_id,

      from_unit_code: fromUnit.code,

      to_unit_code: toUnit.code,

      qty_input: Number(qtyInput.toFixed(6)),

      qty_converted: Number(finalQty.toFixed(6)),

      conversion_path: [fromUnit.code, 'DENSITY', toUnit.code],
    };
  }

  private async resolveFactorToBase(
    itemId: string,
    unitId: string,
    unitCategoryId: string,
    unitFactorToCategoryBase: string | number,
  ): Promise<Decimal> {
    const baseLink =
      await this.uomItemUnitsRepository.findCurrentBaseByItem(itemId);

    if (!baseLink) {
      throw new UnprocessableEntityException({
        code: 'BASE_UNIT_REQUIRED',
        message: 'Item must have a base unit before conversion.',
      });
    }

    if (unitId === baseLink.unit_id) {
      return new Decimal(1);
    }

    const itemUnitLink =
      await this.uomItemUnitsRepository.findCurrentByItemAndUnit(
        itemId,
        unitId,
      );

    if (itemUnitLink && itemUnitLink.is_active) {
      return new Decimal(itemUnitLink.factor_to_base);
    }

    const baseUnit = await this.uomUnitsService.getUnitById(baseLink.unit_id);

    if (unitCategoryId !== baseUnit.category_id) {
      throw new UnprocessableEntityException({
        code: 'CONVERSION_PATH_NOT_FOUND',
        message: 'No conversion path exists between these units for this item.',
      });
    }

    return new Decimal(unitFactorToCategoryBase).div(
      baseUnit.factor_to_category_base,
    );
  }
}
