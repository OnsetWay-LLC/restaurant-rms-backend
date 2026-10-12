import { Module } from '@nestjs/common';

import { AuthModule } from '../../auth/auth.module';
import { DatabaseModule } from '../../database/database.module';

import { RestaurantModule } from '../organization/restaurant/restaurant.module';
import { MenuModule } from '../menu/menu.module';
import { UomModule } from '../uom/uom.module';

import { RecipeBookController } from './recipe-book.controller';
import { RecipeBookRepository } from './recipe-book.repository';
import { RecipeBookService } from './recipe-book.service';
import { RecipeCostingController } from './recipe-costing.controller';
import { RecipeCostingService } from './recipe-costing.service';
import { RecipeExtrasController } from './recipe-extras.controller';
import { RecipeExtrasService } from './recipe-extras.service';
import { RecipeSettingsService } from './recipe-settings.service';
import { RecipesController } from './recipes.controller';
import { RecipesRepository } from './recipes.repository';

/*
 * RecipesController (settings) is listed first so /recipes/settings is
 * matched before /recipes/:id.
 */
@Module({
  imports: [
    DatabaseModule,
    AuthModule,
    RestaurantModule,
    UomModule,
    MenuModule,
  ],
  controllers: [
    RecipesController,
    RecipeBookController,
    RecipeCostingController,
    RecipeExtrasController,
  ],
  providers: [
    RecipesRepository,
    RecipeSettingsService,
    RecipeBookRepository,
    RecipeBookService,
    RecipeCostingService,
    RecipeExtrasService,
  ],
  exports: [RecipeSettingsService, RecipeBookService, RecipeCostingService],
})
export class RecipesModule {}
