import { Injectable, UnprocessableEntityException } from '@nestjs/common';

import Decimal from 'decimal.js';

import { UomUnitsService } from './uom-units.service';

export interface QuantityDisplayResult {
  value: string;
  unit_code: string;
  text: string;
}

@Injectable()
export class UomQuantityDisplayService {
  constructor(private readonly uomUnitsService: UomUnitsService) {}

  async format(
    unitId: string,
    quantity: number | string,
  ): Promise<QuantityDisplayResult> {
    const unit = await this.uomUnitsService.getUnitById(unitId);

    const qty = new Decimal(quantity);

    /*
     * Never silently round indivisible
     * units such as Piece.
     */
    if (!unit.allow_fractional && !qty.isInteger()) {
      throw new UnprocessableEntityException({
        code: 'QTY_FRACTION_ON_INDIVISIBLE_UNIT',
        message: 'Fractional quantity is not allowed for this unit.',
      });
    }

    const decimalPlaces = unit.decimal_places ?? 2;

    const displayed = qty.toDecimalPlaces(decimalPlaces, Decimal.ROUND_HALF_UP);

    const value = displayed.toFixed(decimalPlaces);

    return {
      value,
      unit_code: unit.code,
      text: `${value} ${unit.code}`,
    };
  }
}
