import { Module } from '@nestjs/common';

import { AuthModule } from '../../auth/auth.module';
import { DatabaseModule } from '../../database/database.module';
import { RecipesModule } from '../recipes/recipes.module';
import { RestaurantModule } from '../organization/restaurant/restaurant.module';

import { CouponsService } from './coupons.service';
import { PromotionCompilerService } from './promotion-compiler.service';
import { PromotionExceptionsService } from './promotion-exceptions.service';
import { PromotionJobsService } from './promotion-jobs.service';
import { PromotionLifecycleService } from './promotion-lifecycle.service';
import { PromotionMarginService } from './promotion-margin.service';
import { PromotionReportsService } from './promotion-reports.service';
import { PromotionSettingsService } from './promotion-settings.service';
import { PromotionSimulationService } from './promotion-simulation.service';
import {
  CouponsController,
  OrderPromotionsController,
  PromotionsController,
  PromotionsRuntimeController,
} from './promotions.controllers';
import { PromotionsAdminService } from './promotions-admin.service';
import { PromotionsService } from './promotions.service';

/*
 * PRM — promotions engine and coupons. The static "promotions/*" routes live
 * in PromotionsRuntimeController, which must come before PromotionsController
 * (its ":id" routes would otherwise swallow them).
 */
@Module({
  imports: [DatabaseModule, AuthModule, RestaurantModule, RecipesModule],
  controllers: [
    PromotionsRuntimeController,
    OrderPromotionsController,
    CouponsController,
    PromotionsController,
  ],
  providers: [
    PromotionCompilerService,
    PromotionSettingsService,
    PromotionMarginService,
    PromotionsAdminService,
    PromotionLifecycleService,
    PromotionsService,
    PromotionReportsService,
    PromotionSimulationService,
    PromotionExceptionsService,
    PromotionJobsService,
    CouponsService,
  ],
  exports: [PromotionsService, CouponsService, PromotionSettingsService],
})
export class PromotionsModule {}
