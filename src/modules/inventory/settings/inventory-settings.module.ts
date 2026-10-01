import { Module } from '@nestjs/common';

import { AuthModule } from '../../../auth/auth.module';
import { DatabaseModule } from '../../../database/database.module';

import { RestaurantModule } from '../../organization/restaurant/restaurant.module';

import { InventorySettingsController } from './inventory-settings.controller';
import { InventorySettingsRepository } from './inventory-settings.repository';
import { InventorySettingsService } from './inventory-settings.service';

@Module({
  imports: [DatabaseModule, AuthModule, RestaurantModule],

  controllers: [InventorySettingsController],

  providers: [InventorySettingsService, InventorySettingsRepository],

  exports: [InventorySettingsService],
})
export class InventorySettingsModule {}
