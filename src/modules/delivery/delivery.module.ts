import { Module } from '@nestjs/common';

import { AuthModule } from '../../auth/auth.module';
import { DatabaseModule } from '../../database/database.module';

import { AccountingModule } from '../accounting/accounting.module';
import { MenuModule } from '../menu/menu.module';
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
  ],
  controllers: [
    DriversController,
    ZonesController,
    ProvidersController,
    CommissionsController,
    PriceListsController,
    MappingsController,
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
  ],
})
export class DeliveryModule {}
