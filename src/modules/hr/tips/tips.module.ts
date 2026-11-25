import { Module } from '@nestjs/common';

import { AuthModule } from '../../../auth/auth.module';
import { DatabaseModule } from '../../../database/database.module';

import { RestaurantModule } from '../../organization/restaurant/restaurant.module';

import { TipDistributionsController } from './tip-distributions.controller';
import { TipDistributionsService } from './tip-distributions.service';

/* FR-HRM-018 — tips / service charge distribution feeding the payroll. */
@Module({
  imports: [DatabaseModule, AuthModule, RestaurantModule],
  controllers: [TipDistributionsController],
  providers: [TipDistributionsService],
  exports: [TipDistributionsService],
})
export class HrTipsModule {}
