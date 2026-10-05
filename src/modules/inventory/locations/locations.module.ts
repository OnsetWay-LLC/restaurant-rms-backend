import { Module } from '@nestjs/common';

import { AuthModule } from '../../../auth/auth.module';
import { DatabaseModule } from '../../../database/database.module';

import { RestaurantModule } from '../../organization/restaurant/restaurant.module';

import { LocationsController } from './locations.controller';
import { LocationsRepository } from './locations.repository';
import { LocationsService } from './locations.service';

/*
 * WHS — shelves (whs_locations).
 */
@Module({
  imports: [DatabaseModule, AuthModule, RestaurantModule],

  controllers: [LocationsController],

  providers: [LocationsService, LocationsRepository],
})
export class InventoryLocationsModule {}
