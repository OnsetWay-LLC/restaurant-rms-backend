import { Module } from '@nestjs/common';

import { AuthModule } from '../../auth/auth.module';
import { DatabaseModule } from '../../database/database.module';
import { StockMovementsModule } from '../inventory/stock-movements/stock-movements.module';
import { NotificationsCoreModule } from '../notifications/notifications-core.module';
import { RestaurantModule } from '../organization/restaurant/restaurant.module';

import { QualityAlertsService } from './alerts/quality-alerts.service';
import { QualityAuditService } from './common/quality-audit.service';
import { QualitySettingsService } from './common/quality-settings.service';
import { ComplaintsService } from './complaints/complaints.service';
import { ComplianceService } from './compliance/compliance.service';
import { HaccpService } from './haccp/haccp.service';
import { HoldsService } from './holds/holds.service';
import { ComplianceScheduleService } from './compliance/compliance-schedule.service';
import { DishMealsService } from './meals/dish-meals.service';
import { MealsService } from './meals/meals.service';
import {
  ComplianceScheduleController,
  DishMealsController,
} from './n8-quality.controllers';
import { QualityJobsService } from './quality-jobs.service';
import {
  AlertsController,
  ComplaintsController,
  ComplianceController,
  HaccpController,
  HoldsController,
  MealsController,
  QualitySettingsController,
  SegregationController,
  TraceController,
  VarianceController,
  WasteController,
} from './quality.controllers';
import { SodService } from './sod/sod.service';
import { TraceService } from './trace/trace.service';
import { VarianceService } from './variance/variance.service';
import { WasteService } from './waste/waste.service';

/*
 * QLT - quality, waste, HACCP, trace / recall, staff meals, complaints,
 * recipe compliance, daily variance, cost allocation, unified alerts.
 * Exports HoldsService (POS: ITEM_ON_HOLD check) and QualityAlertsService
 * (other modules raise quality alerts).
 */
@Module({
  imports: [
    DatabaseModule,
    AuthModule,
    RestaurantModule,
    StockMovementsModule,
    NotificationsCoreModule,
  ],
  controllers: [
    QualitySettingsController,
    WasteController,
    HaccpController,
    TraceController,
    HoldsController,
    DishMealsController,
    MealsController,
    ComplianceScheduleController,
    ComplaintsController,
    ComplianceController,
    VarianceController,
    SegregationController,
    AlertsController,
  ],
  providers: [
    QualityAuditService,
    QualitySettingsService,
    QualityAlertsService,
    SodService,
    WasteService,
    HaccpService,
    TraceService,
    HoldsService,
    MealsService,
    DishMealsService,
    ComplianceScheduleService,
    ComplaintsService,
    ComplianceService,
    VarianceService,
    QualityJobsService,
  ],
  exports: [HoldsService, QualityAlertsService, WasteService],
})
export class QualityModule {}
