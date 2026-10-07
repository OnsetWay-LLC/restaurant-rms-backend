import { Module } from '@nestjs/common';

import { AuthModule } from '../../auth/auth.module';
import { DatabaseModule } from '../../database/database.module';

import { RestaurantModule } from '../organization/restaurant/restaurant.module';

import { MenuCategoriesService } from './menu-categories.service';
import { MenuController } from './menu.controller';
import { MenuItemsService } from './menu-items.service';
import { MenuModifiersService } from './menu-modifiers.service';
import { MenuRepository } from './menu.repository';

@Module({
  imports: [DatabaseModule, AuthModule, RestaurantModule],
  controllers: [MenuController],
  providers: [
    MenuRepository,
    MenuCategoriesService,
    MenuItemsService,
    MenuModifiersService,
  ],
  exports: [MenuRepository],
})
export class MenuModule {}
