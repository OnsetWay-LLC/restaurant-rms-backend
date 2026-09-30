import { Module } from '@nestjs/common';

import { AuthModule } from '../../../auth/auth.module';
import { DatabaseModule } from '../../../database/database.module';

import { RestaurantModule } from '../../organization/restaurant/restaurant.module';

import { PositionsController } from './positions.controller';
import { PositionsRepository } from './positions.repository';
import { PositionsService } from './positions.service';

@Module({
  imports: [DatabaseModule, AuthModule, RestaurantModule],

  controllers: [PositionsController],

  providers: [PositionsService, PositionsRepository],

  exports: [PositionsService],
})
export class PositionsModule {}
