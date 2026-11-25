import { Module } from '@nestjs/common';

import { AuthModule } from '../../../auth/auth.module';
import { DatabaseModule } from '../../../database/database.module';
import { RestaurantModule } from '../../organization/restaurant/restaurant.module';

import { InventoryHubController } from './inventory-hub.controller';
import { InventoryHubService } from './inventory-hub.service';

/* T1_REPORTS_IO: the nine inventory report-hub reports (read-only). */
@Module({
  imports: [DatabaseModule, AuthModule, RestaurantModule],
  controllers: [InventoryHubController],
  providers: [InventoryHubService],
})
export class InventoryHubModule {}
