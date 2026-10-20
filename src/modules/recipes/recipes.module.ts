import { Module } from '@nestjs/common';

import { AuthModule } from '../../auth/auth.module';
import { DatabaseModule } from '../../database/database.module';

import { NotificationsCoreModule } from '../notifications/notifications-core.module';
import { RestaurantModule } from '../organization/restaurant/restaurant.module';
import { MenuModule } from '../menu/menu.module';
import { StockMovementsModule } from '../inventory/stock-movements/stock-movements.module';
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
import { RecipeCostingController } from './recipe-costing.controller';
import { RecipeCostingService } from './recipe-costing.service';
import { RecipeExtrasController } from './recipe-extras.controller';
import { RecipeExtrasService } from './recipe-extras.service';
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
  ],
  controllers: [
    RecipesController,
    RecipeProductionController,
    RecipeReportsController,
    RecipeAvailabilityController,
    RecipeHistoryController,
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
    RecipeSpecCardRepository,
    RecipeSpecCardService,
    RecipeAvailabilityRepository,
    RecipeAvailabilityService,
    RecipeHistoryRepository,
    RecipeHistoryService,
  ],
  exports: [RecipeSettingsService, RecipeBookService, RecipeCostingService],
})
export class RecipesModule {}
