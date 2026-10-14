import { Module } from '@nestjs/common';

import { AuthModule } from '../../../auth/auth.module';
import { DatabaseModule } from '../../../database/database.module';

import { NotificationsCoreModule } from '../../notifications/notifications-core.module';
import { RestaurantModule } from '../../organization/restaurant/restaurant.module';
import { StockMovementsModule } from '../stock-movements/stock-movements.module';

import { StockCountsController } from './stock-counts.controller';
import { StockCountsRepository } from './stock-counts.repository';
import { StockCountsService } from './stock-counts.service';

/*
 * FR-INV-007 — stock counts (inv_stock_counts).
 */
@Module({
  imports: [
    DatabaseModule,
    AuthModule,
    RestaurantModule,
    StockMovementsModule,
    NotificationsCoreModule,
  ],

  controllers: [StockCountsController],

  providers: [StockCountsService, StockCountsRepository],
})
export class InventoryStockCountsModule {}
