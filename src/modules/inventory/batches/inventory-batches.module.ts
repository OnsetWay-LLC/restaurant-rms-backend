import { Module } from '@nestjs/common';

import { AuthModule } from '../../../auth/auth.module';
import { DatabaseModule } from '../../../database/database.module';

import { RestaurantModule } from '../../organization/restaurant/restaurant.module';

import { InventoryBatchesController } from './inventory-batches.controller';
import { InventoryBatchesRepository } from './inventory-batches.repository';
import { InventoryBatchesService } from './inventory-batches.service';

@Module({
  imports: [DatabaseModule, AuthModule, RestaurantModule],

  controllers: [InventoryBatchesController],

  providers: [InventoryBatchesService, InventoryBatchesRepository],

  exports: [InventoryBatchesService],
})
export class InventoryBatchesModule {}
