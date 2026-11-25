import { Module } from '@nestjs/common';

import { AuthModule } from '../../auth/auth.module';
import { DatabaseModule } from '../../database/database.module';

import { AccountingModule } from '../accounting/accounting.module';
import { StockMovementsModule } from '../inventory/stock-movements/stock-movements.module';
import { MapModule } from '../map/map.module';
import { MenuModule } from '../menu/menu.module';
import { RatingsModule } from '../ratings/ratings.module';
import { RestaurantModule } from '../organization/restaurant/restaurant.module';

import { CommissionsController } from './commissions/commissions.controller';
import { CommissionsRepository } from './commissions/commissions.repository';
import { CommissionsService } from './commissions/commissions.service';
import { DriversController } from './drivers/drivers.controller';
import { DriversRepository } from './drivers/drivers.repository';
import { DriversService } from './drivers/drivers.service';
import { MappingsController } from './mappings/mappings.controller';
import { MappingsRepository } from './mappings/mappings.repository';
import { MappingsService } from './mappings/mappings.service';
import { PriceListsController } from './price-lists/price-lists.controller';
import { PriceListsRepository } from './price-lists/price-lists.repository';
import { PriceListsService } from './price-lists/price-lists.service';
import { ProvidersController } from './providers/providers.controller';
import { ProvidersRepository } from './providers/providers.repository';
import { ProvidersService } from './providers/providers.service';
import { DlvAdminService } from './ops/dlv-admin.service';
import { DlvCyclesService } from './ops/dlv-cycles.service';
import { DlvDispatchService } from './ops/dlv-dispatch.service';
import { DlvDriverCashService } from './ops/dlv-driver-cash.service';
import { DlvMapBridge } from './ops/dlv-map-bridge.service';
import { DlvOpsJobsService } from './ops/dlv-ops-jobs.service';
import { DlvOrdersService } from './ops/dlv-orders.service';
import { DlvPlatformOrdersService } from './ops/dlv-platform-orders.service';
import { DlvReconciliationService } from './ops/dlv-reconciliation.service';
import { DlvReportsService } from './ops/dlv-reports.service';
import { DlvStatementsService } from './ops/dlv-statements.service';
import { PendingTaxInvoicePort } from './ops/dlv-ports';
import {
  DlvAdminController,
  DlvDispatchController,
  DlvDriverCashController,
  DlvOrdersController,
} from './ops/dlv-ops.controllers';
import {
  DlvCyclesController,
  DlvPlatformOrdersController,
  DlvReconController,
  DlvStatementsController,
  DlvWebhookController,
  DlvWebhookEventsController,
} from './ops/dlv-settlement.controllers';
import {
  DlvEventsService,
  PLATFORM_OUTBOUND,
  TAX_INVOICE_PORT,
} from './ops/ops.common';
import {
  PlatAdaptersController,
  PlatMenuSyncController,
  PlatOrdersController,
  PlatQueueController,
  PlatRatingsController,
} from './platform/plat.controllers';
import { PlatAdaptersService } from './platform/plat-adapters.service';
import { PlatConfigService } from './platform/plat-config.service';
import { PlatJobsService } from './platform/plat-jobs.service';
import { PlatMenuSyncService } from './platform/plat-menu-sync.service';
import {
  HttpPlatformOutbound,
  PlatOutboundService,
} from './platform/plat-outbound.service';
import {
  PLATFORM_RATING_SINK,
  PlatRatingsService,
} from './platform/plat-ratings.service';
import { RtgPlatformRatingSink } from './platform/plat-rating-sink';
import { PlatRatingSyncJob } from './platform/plat-rating-sync.job';
import { PlatReturnsService } from './platform/plat-returns.service';
import {
  FetchPlatHttpClient,
  PLAT_HTTP,
  PlatSenderService,
} from './platform/plat-sender.service';
import { ZonesController } from './zones/zones.controller';
import { ZonesRepository } from './zones/zones.repository';
import { ZonesService } from './zones/zones.service';

/*
 * DLV — delivery master data (SRS FR-DLV-001…015 setup part): drivers
 * and shifts, zones, delivery companies, commissions and fee bearing,
 * platform price lists and menu mapping. Orders, dispatch, cash custody,
 * webhooks and reconciliation come with the POS.
 */
@Module({
  imports: [
    DatabaseModule,
    AuthModule,
    RestaurantModule,
    MenuModule,
    AccountingModule,
    StockMovementsModule,
    MapModule,
    RatingsModule,
  ],
  controllers: [
    DriversController,
    ZonesController,
    ProvidersController,
    CommissionsController,
    PriceListsController,
    MappingsController,
    DlvOrdersController,
    DlvDispatchController,
    DlvDriverCashController,
    DlvAdminController,
    DlvWebhookController,
    DlvPlatformOrdersController,
    DlvWebhookEventsController,
    DlvStatementsController,
    DlvReconController,
    DlvCyclesController,
    PlatAdaptersController,
    PlatQueueController,
    PlatMenuSyncController,
    PlatOrdersController,
    PlatRatingsController,
  ],
  providers: [
    DriversRepository,
    DriversService,
    ZonesRepository,
    ZonesService,
    ProvidersRepository,
    ProvidersService,
    CommissionsRepository,
    CommissionsService,
    PriceListsRepository,
    PriceListsService,
    MappingsRepository,
    MappingsService,
    DlvEventsService,
    DlvMapBridge,
    DlvOrdersService,
    DlvDispatchService,
    DlvDriverCashService,
    DlvAdminService,
    DlvPlatformOrdersService,
    DlvStatementsService,
    DlvReconciliationService,
    DlvCyclesService,
    DlvReportsService,
    DlvOpsJobsService,
    { provide: PLAT_HTTP, useClass: FetchPlatHttpClient },
    PlatSenderService,
    PlatConfigService,
    PlatRatingsService,
    PlatAdaptersService,
    PlatOutboundService,
    PlatMenuSyncService,
    PlatReturnsService,
    PlatJobsService,
    /* Z1_GLUE: the platform ratings go to the ratings module (N4) */
    { provide: PLATFORM_RATING_SINK, useClass: RtgPlatformRatingSink },
    PlatRatingSyncJob,
    { provide: PLATFORM_OUTBOUND, useClass: HttpPlatformOutbound },
    { provide: TAX_INVOICE_PORT, useClass: PendingTaxInvoicePort },
  ],
  exports: [
    DlvEventsService,
    DlvOrdersService,
    PlatRatingsService,
    PlatMenuSyncService,
  ],
})
export class DeliveryModule {}
