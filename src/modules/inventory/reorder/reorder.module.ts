import { Module } from '@nestjs/common';

import { AuthModule } from '../../../auth/auth.module';
import { DatabaseModule } from '../../../database/database.module';

import { NotificationsCoreModule } from '../../notifications/notifications-core.module';
import { RestaurantModule } from '../../organization/restaurant/restaurant.module';
import { UomModule } from '../../uom/uom.module';

import { ReorderController } from './reorder.controller';
import { ReorderRepository } from './reorder.repository';
import { ReorderService } from './reorder.service';

/*
 * FR-INV-009 — reorder level and alerts. ReorderService is used by
 * StockMovementsModule (check after every movement).
 */
@Module({
  imports: [
    DatabaseModule,
    AuthModule,
    RestaurantModule,
    UomModule,
    NotificationsCoreModule,
  ],

  controllers: [ReorderController],

  providers: [ReorderService, ReorderRepository],

  exports: [ReorderService],
})
export class InventoryReorderModule {}
