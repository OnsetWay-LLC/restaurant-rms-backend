import { Module } from '@nestjs/common';

import { AuthModule } from '../../../auth/auth.module';
import { DatabaseModule } from '../../../database/database.module';
import { RestaurantModule } from '../../organization/restaurant/restaurant.module';

import { WarehousesModule } from '../warehouses/warehouses.module';

import { SupplyLinksCoreModule } from './supply-links-core.module';
import { WarehouseSupplyLinksController } from './warehouse-supply-links.controller';
import { WarehouseSupplyLinksRepository } from './warehouse-supply-links.repository';
import { WarehouseSupplyLinksService } from './warehouse-supply-links.service';

@Module({
  imports: [
    DatabaseModule,
    AuthModule,
    RestaurantModule,
    WarehousesModule,
    SupplyLinksCoreModule,
  ],

  controllers: [WarehouseSupplyLinksController],

  providers: [WarehouseSupplyLinksService, WarehouseSupplyLinksRepository],
})
export class WarehouseSupplyLinksModule {}
