import { Module } from '@nestjs/common';

import { AuthModule } from '../../../auth/auth.module';

import { DatabaseModule } from '../../../database/database.module';

import { BranchesModule } from '../../organization/branches/branches.module';

import { EntitlementsModule } from '../../organization/entitlements/entitlements.module';

import { RestaurantModule } from '../../organization/restaurant/restaurant.module';

import { NotificationsCoreModule } from '../../notifications/notifications-core.module';

import { SupplyLinksCoreModule } from '../warehouse-supply-links/supply-links-core.module';

import { StockMovementsModule } from '../stock-movements/stock-movements.module';

import { WarehousesController } from './warehouses.controller';

import { WarehousesRepository } from './warehouses.repository';

import { WarehousesService } from './warehouses.service';

@Module({
  imports: [
    DatabaseModule,

    RestaurantModule,

    EntitlementsModule,

    BranchesModule,

    AuthModule,

    NotificationsCoreModule,

    SupplyLinksCoreModule,

    StockMovementsModule,
  ],

  controllers: [WarehousesController],

  providers: [WarehousesService, WarehousesRepository],

  exports: [WarehousesService],
})
export class WarehousesModule {}
