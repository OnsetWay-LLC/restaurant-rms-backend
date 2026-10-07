import { Module } from '@nestjs/common';

import { AuthModule } from '../../auth/auth.module';
import { DatabaseModule } from '../../database/database.module';

import { RestaurantModule } from '../organization/restaurant/restaurant.module';

import { MenuAvailabilityService } from './menu-availability.service';
import { MenuCategoriesService } from './menu-categories.service';
import { MenuConfigController } from './menu-config.controller';
import { MenuConfigRepository } from './menu-config.repository';
import { MenuController } from './menu.controller';
import { MenuItemsService } from './menu-items.service';
import { MenuModifiersService } from './menu-modifiers.service';
import { MenuPricingService } from './menu-pricing.service';
import { MenuRepository } from './menu.repository';

@Module({
  imports: [DatabaseModule, AuthModule, RestaurantModule],
  controllers: [MenuController, MenuConfigController],
  providers: [
    MenuRepository,
    MenuCategoriesService,
    MenuItemsService,
    MenuModifiersService,
    MenuConfigRepository,
    MenuPricingService,
    MenuAvailabilityService,
  ],
  exports: [MenuRepository, MenuPricingService, MenuAvailabilityService],
})
export class MenuModule {}
