import { Module } from '@nestjs/common';

import { AuthModule } from '../../auth/auth.module';
import { PosModule } from '../pos/pos.module';
import { DatabaseModule } from '../../database/database.module';
import { RestaurantModule } from '../organization/restaurant/restaurant.module';

import { EscPosNetworkProvider } from './escpos-network.provider';
import { KdsJobsService } from './kds-jobs.service';
import { KdsPrintRouterService } from './kds-print-router.service';
import { KdsPrintService } from './kds-print.service';
import { KdsRecipesController } from './kds-recipes.controller';
import { KdsRecipesService } from './kds-recipes.service';
import { KdsRoutingService } from './kds-routing.service';
import { KdsSettingsService } from './kds-settings.service';
import { KdsSyncService } from './kds-sync.service';
import { KdsTicketsService } from './kds-tickets.service';
import {
  KdsPrintController,
  KdsSettingsController,
  KdsTicketsController,
} from './kds.controllers';
import { KdsPosBridge } from './pos-bridge';
import {
  MockPrinterProvider,
  PrinterProviderRegistry,
} from './printer-provider';

/*
 * K1_KDS — KDS ticket entity, course fire, bump / recall, rush mode, station
 * load and kitchen print jobs. Routes live under /api/v1/kds and do not touch
 * the existing /pos/kitchen routes.
 */
@Module({
  imports: [DatabaseModule, AuthModule, RestaurantModule, PosModule],
  controllers: [
    KdsTicketsController,
    KdsSettingsController,
    KdsPrintController,
    KdsRecipesController,
  ],
  providers: [
    MockPrinterProvider,
    PrinterProviderRegistry,
    EscPosNetworkProvider,
    KdsSettingsService,
    KdsPrintService,
    KdsPrintRouterService,
    KdsRoutingService,
    KdsSyncService,
    KdsPosBridge,
    KdsTicketsService,
    KdsRecipesService,
    KdsJobsService,
  ],
  exports: [KdsSyncService, KdsPrintService, PrinterProviderRegistry],
})
export class KdsModule {}
