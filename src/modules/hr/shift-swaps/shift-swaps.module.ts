import { Module } from '@nestjs/common';

import { AuthModule } from '../../../auth/auth.module';
import { DatabaseModule } from '../../../database/database.module';

import { RestaurantModule } from '../../organization/restaurant/restaurant.module';

import { ShiftSwapsController } from './shift-swaps.controller';
import { ShiftSwapsRepository } from './shift-swaps.repository';
import { ShiftSwapsService } from './shift-swaps.service';

@Module({
  imports: [DatabaseModule, AuthModule, RestaurantModule],
  controllers: [ShiftSwapsController],
  providers: [ShiftSwapsRepository, ShiftSwapsService],
})
export class HrShiftSwapsModule {}
