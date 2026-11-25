import { Module } from '@nestjs/common';

import { AuthModule } from '../../auth/auth.module';
import { DatabaseModule } from '../../database/database.module';
import { RestaurantModule } from '../organization/restaurant/restaurant.module';
import { RecipesModule } from '../recipes/recipes.module';
import { UomModule } from '../uom/uom.module';

import { ClarityService } from './clarity.service';
import { ExecutionService } from './execution.service';
import { PlanningConfigService } from './planning-config.service';
import { PlanningJobsService } from './planning-jobs.service';
import {
  ClarityController,
  PlanningConfigController,
  ProductionPlansController,
  RecipeChangeController,
} from './planning.controllers';
import { PlansService } from './plans.service';
import { RecipeChangeService } from './recipe-change.service';
import { RequirementsService } from './requirements.service';
import { SchedulingService } from './scheduling.service';

/*
 * PPL — production planning and the recipe change cycle.
 * ProductionPlansController (which owns "production-plans/:id") is listed
 * last so the static config / recipe-change-proposals routes match first.
 */
@Module({
  imports: [
    DatabaseModule,
    AuthModule,
    RestaurantModule,
    RecipesModule,
    UomModule,
  ],
  controllers: [
    PlanningConfigController,
    RecipeChangeController,
    ClarityController,
    ProductionPlansController,
  ],
  providers: [
    PlanningConfigService,
    PlansService,
    RequirementsService,
    SchedulingService,
    ExecutionService,
    RecipeChangeService,
    ClarityService,
    PlanningJobsService,
  ],
  exports: [PlansService, RecipeChangeService, ClarityService],
})
export class PlanningModule {}
