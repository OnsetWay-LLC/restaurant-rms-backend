import { Module } from '@nestjs/common';

import { AccountingModule } from '../accounting/accounting.module';
import { AuthModule } from '../../auth/auth.module';
import { DatabaseModule } from '../../database/database.module';

import { NotificationsCoreModule } from '../notifications/notifications-core.module';
import { RestaurantModule } from '../organization/restaurant/restaurant.module';
import { MenuModule } from '../menu/menu.module';
import { StockMovementsModule } from '../inventory/stock-movements/stock-movements.module';
import { PinService } from '../pos/common/pin.service';
import { UomModule } from '../uom/uom.module';

import { RecipeAvailabilityController } from './recipe-availability.controller';
import { RecipeAvailabilityRepository } from './recipe-availability.repository';
import { RecipeAvailabilityService } from './recipe-availability.service';
import { RecipeHistoryController } from './recipe-history.controller';
import { RecipeHistoryRepository } from './recipe-history.repository';
import { RecipeHistoryService } from './recipe-history.service';
import { RecipeBookController } from './recipe-book.controller';
import { RecipeBookRepository } from './recipe-book.repository';
import { RecipeBookService } from './recipe-book.service';
import { RecipeN8Controller } from './recipe-n8.controller';
import { RecipeAllergensService } from './recipe-allergens.service';
import { RecipeIoService } from './recipe-io.service';
import { RecipeCostingController } from './recipe-costing.controller';
import { RecipeCostingService } from './recipe-costing.service';
import { RecipeExtrasController } from './recipe-extras.controller';
import { RecipeExtrasService } from './recipe-extras.service';
import {
  RecipeProductionConfigController,
  RecipeProductionOrdersController,
  RecipeProductionReportsController,
  RecipeProductionReworksController,
} from './recipe-production-orders.controller';
import { RecipeProductionExtrasService } from './recipe-production-extras.service';
import { RecipeProductionOrdersRepository } from './recipe-production-orders.repository';
import { RecipeProductionOrdersService } from './recipe-production-orders.service';
import { RecipeProductionPinService } from './recipe-production-pin.service';
import { RecipeProductionSettingsService } from './recipe-production-settings.service';
import { RecipeProductionController } from './recipe-production.controller';
import { RecipeProductionRepository } from './recipe-production.repository';
import { RecipeProductionService } from './recipe-production.service';
import { RecipeReportsController } from './recipe-reports.controller';
import { RecipeSpecCardController } from './recipe-spec-card.controller';
import { RecipeSpecCardRepository } from './recipe-spec-card.repository';
import { RecipeSpecCardService } from './recipe-spec-card.service';
import { RecipeSettingsService } from './recipe-settings.service';
import { RecipesController } from './recipes.controller';
import { RecipesRepository } from './recipes.repository';

/*
 * RecipesController (settings) and RecipeProductionController are listed
 * before RecipeBookController so /recipes/settings and /recipes/production
 * are matched before /recipes/:id.
 */
@Module({
  imports: [
    DatabaseModule,
    AuthModule,
    RestaurantModule,
    UomModule,
    MenuModule,
    StockMovementsModule,
    NotificationsCoreModule,
    AccountingModule,
  ],
  controllers: [
    RecipesController,
    RecipeProductionController,
    RecipeProductionOrdersController,
    RecipeProductionReworksController,
    RecipeProductionConfigController,
    RecipeProductionReportsController,
    RecipeReportsController,
    RecipeAvailabilityController,
    RecipeHistoryController,
    RecipeN8Controller,
    RecipeBookController,
    RecipeCostingController,
    RecipeExtrasController,
    RecipeSpecCardController,
  ],
  providers: [
    RecipesRepository,
    RecipeSettingsService,
    RecipeBookRepository,
    RecipeBookService,
    RecipeCostingService,
    RecipeExtrasService,
    RecipeProductionRepository,
    RecipeProductionService,
    RecipeProductionOrdersRepository,
    RecipeProductionOrdersService,
    RecipeProductionExtrasService,
    RecipeProductionPinService,
    RecipeProductionSettingsService,
    PinService,
    RecipeSpecCardRepository,
    RecipeSpecCardService,
    RecipeAvailabilityRepository,
    RecipeAvailabilityService,
    RecipeHistoryRepository,
    RecipeHistoryService,
    RecipeAllergensService,
    RecipeIoService,
  ],
  exports: [RecipeSettingsService, RecipeBookService, RecipeCostingService],
})
export class RecipesModule {}
