import { Module } from '@nestjs/common';

import { AuthModule } from '../../../auth/auth.module';
import { DatabaseModule } from '../../../database/database.module';

import { RestaurantModule } from '../../organization/restaurant/restaurant.module';
import { UomModule } from '../../uom/uom.module';

import { InventoryItemsController } from './inventory-items.controller';
import { InventoryItemsRepository } from './inventory-items.repository';
import { InventoryItemsService } from './inventory-items.service';

@Module({
  imports: [DatabaseModule, AuthModule, RestaurantModule, UomModule],

  controllers: [InventoryItemsController],

  providers: [InventoryItemsService, InventoryItemsRepository],

  exports: [InventoryItemsService],
})
export class InventoryItemsModule {}
