import { Module } from '@nestjs/common';

import { AuthModule } from '../../auth/auth.module';
import { DatabaseModule } from '../../database/database.module';

import { RestaurantModule } from '../organization/restaurant/restaurant.module';

import { RecipeSettingsService } from './recipe-settings.service';
import { RecipesController } from './recipes.controller';
import { RecipesRepository } from './recipes.repository';

@Module({
  imports: [DatabaseModule, AuthModule, RestaurantModule],
  controllers: [RecipesController],
  providers: [RecipesRepository, RecipeSettingsService],
  exports: [RecipeSettingsService],
})
export class RecipesModule {}
