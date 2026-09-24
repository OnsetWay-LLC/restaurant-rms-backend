import { Module } from '@nestjs/common';

import { AuthModule } from '../../auth/auth.module';
import { DatabaseModule } from '../../database/database.module';

import { RestaurantModule } from '../organization/restaurant/restaurant.module';

import { UomCategoriesController } from './uom-categories.controller';
import { UomCategoriesRepository } from './uom-categories.repository';
import { UomCategoriesService } from './uom-categories.service';

import { UomUnitsController } from './uom-units.controller';
import { UomUnitsRepository } from './uom-units.repository';
import { UomUnitsService } from './uom-units.service';

import { UomItemUnitsController } from './uom-item-units.controller';
import { UomItemUnitsRepository } from './uom-item-units.repository';
import { UomItemUnitsService } from './uom-item-units.service';
import { UomConversionController } from './uom-conversion.controller';
import { UomConversionService } from './uom-conversion.service';
import { UomItemDensityController } from './uom-item-density.controller';
import { UomItemDensityRepository } from './uom-item-density.repository';
import { UomItemDensityService } from './uom-item-density.service';
import { UomQuantityDisplayService } from './uom-quantity-display.service';
@Module({
  imports: [DatabaseModule, AuthModule, RestaurantModule],

  controllers: [
    UomCategoriesController,
    UomUnitsController,
    UomItemUnitsController,
    UomConversionController,
    UomItemDensityController,
  ],

  providers: [
    UomCategoriesService,
    UomCategoriesRepository,

    UomUnitsService,
    UomUnitsRepository,

    UomItemUnitsService,
    UomItemUnitsRepository,

    UomConversionService,
    UomItemDensityService,
    UomItemDensityRepository,
    UomQuantityDisplayService,
  ],
  exports: [
    UomCategoriesService,
    UomUnitsService,
    UomItemUnitsService,

    UomConversionService,
    UomItemDensityService,
    UomQuantityDisplayService,
  ],
})
export class UomModule {}
