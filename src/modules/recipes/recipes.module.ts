import { Module } from '@nestjs/common';

import { AuthModule } from '../../auth/auth.module';
import { DatabaseModule } from '../../database/database.module';

import { RestaurantModule } from '../organization/restaurant/restaurant.module';
import { UomModule } from '../uom/uom.module';

import { RecipeBookController } from './recipe-book.controller';
import { RecipeBookRepository } from './recipe-book.repository';
import { RecipeBookService } from './recipe-book.service';
import { RecipeSettingsService } from './recipe-settings.service';
import { RecipesController } from './recipes.controller';
import { RecipesRepository } from './recipes.repository';

/*
 * RecipesController (settings) is listed first so /recipes/settings is
 * matched before /recipes/:id.
 */
@Module({
  imports: [DatabaseModule, AuthModule, RestaurantModule, UomModule],
  controllers: [RecipesController, RecipeBookController],
  providers: [
    RecipesRepository,
    RecipeSettingsService,
    RecipeBookRepository,
    RecipeBookService,
  ],
  exports: [RecipeSettingsService, RecipeBookService],
})
export class RecipesModule {}
