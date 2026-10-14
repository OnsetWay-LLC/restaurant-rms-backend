import { Module } from '@nestjs/common';

import { AuthModule } from '../../auth/auth.module';
import { DatabaseModule } from '../../database/database.module';

import { RestaurantModule } from '../organization/restaurant/restaurant.module';
import { TaxModule } from '../tax/tax.module';

import { MenuAvailabilityService } from './menu-availability.service';
import { MenuBranchService } from './menu-branch.service';
import { MenuCategoriesService } from './menu-categories.service';
import { MenuCombosController } from './menu-combos.controller';
import { MenuCombosRepository } from './menu-combos.repository';
import { MenuCombosService } from './menu-combos.service';
import { MenuConfigController } from './menu-config.controller';
import { MenuConfigRepository } from './menu-config.repository';
import { MenuController } from './menu.controller';
import { MenuItemsService } from './menu-items.service';
import { MenuModifiersService } from './menu-modifiers.service';
import { MenuPricingService } from './menu-pricing.service';
import { MenuRepository } from './menu.repository';

@Module({
  imports: [DatabaseModule, AuthModule, RestaurantModule, TaxModule],
  controllers: [MenuController, MenuConfigController, MenuCombosController],
  providers: [
    MenuRepository,
    MenuCategoriesService,
    MenuItemsService,
    MenuModifiersService,
    MenuConfigRepository,
    MenuPricingService,
    MenuAvailabilityService,
    MenuCombosRepository,
    MenuCombosService,
    MenuBranchService,
  ],
  exports: [
    MenuRepository,
    MenuPricingService,
    MenuAvailabilityService,
    MenuBranchService,
  ],
})
export class MenuModule {}
