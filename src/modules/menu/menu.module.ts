import { Module } from '@nestjs/common';

import { AuthModule } from '../../auth/auth.module';
import { DatabaseModule } from '../../database/database.module';

import { NotificationsCoreModule } from '../notifications/notifications-core.module';
import { RestaurantModule } from '../organization/restaurant/restaurant.module';
import { TaxModule } from '../tax/tax.module';

import { MenuAvailabilityService } from './menu-availability.service';
import { MenuBrandingController } from './menu-branding.controller';
import { MenuBrandingRepository } from './menu-branding.repository';
import { MenuBrandingService } from './menu-branding.service';
import { MenuBranchService } from './menu-branch.service';
import { MenuBuilderService } from './menu-builder.service';
import { MenuMealService } from './menu-meal.service';
import { MenuCategoriesService } from './menu-categories.service';
import { MenuChangedInterceptor } from './menu-changed.interceptor';
import { MenuChangesService } from './menu-changes.service';
import { MenuCombosController } from './menu-combos.controller';
import { MenuCombosRepository } from './menu-combos.repository';
import { MenuCombosService } from './menu-combos.service';
import { MenuConfigController } from './menu-config.controller';
import { MenuConfigRepository } from './menu-config.repository';
import { MenuController } from './menu.controller';
import { MenuLayerImageController } from './menu-layer-image.controller';
import { MenuLayerImageService } from './menu-layer-image.service';
import { MenuExpiryJobsService } from './menu-expiry-jobs.service';
import { MenuItemsService } from './menu-items.service';
import { MenuLocaleService } from './menu-locale.service';
import { MenuModifiersService } from './menu-modifiers.service';
import { MenuPricingService } from './menu-pricing.service';
import { MenuRepository } from './menu.repository';
import { MenuScanService } from './menu-scan.service';

@Module({
  imports: [
    DatabaseModule,
    AuthModule,
    RestaurantModule,
    TaxModule,
    NotificationsCoreModule,
  ],
  controllers: [
    MenuController,
    MenuConfigController,
    MenuCombosController,
    MenuBrandingController,
    MenuLayerImageController,
  ],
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
    MenuBuilderService,
    MenuMealService,
    MenuLocaleService,
    MenuChangesService,
    MenuChangedInterceptor,
    MenuBrandingRepository,
    MenuBrandingService,
    MenuLayerImageService,
    MenuScanService,
    MenuExpiryJobsService,
  ],
  exports: [
    MenuRepository,
    MenuPricingService,
    MenuAvailabilityService,
    MenuBranchService,
    MenuBuilderService,
    MenuMealService,
    MenuLocaleService,
    MenuChangesService,
  ],
})
export class MenuModule {}
