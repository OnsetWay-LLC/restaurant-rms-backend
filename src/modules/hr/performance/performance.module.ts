import { Module } from '@nestjs/common';

import { AuthModule } from '../../../auth/auth.module';
import { DatabaseModule } from '../../../database/database.module';

import { NotificationsModule } from '../../notifications/notifications.module';
import { RestaurantModule } from '../../organization/restaurant/restaurant.module';

import { PerformanceController } from './performance.controller';
import { PerformanceRepository } from './performance.repository';
import { PerformanceService } from './performance.service';

@Module({
  imports: [DatabaseModule, AuthModule, RestaurantModule, NotificationsModule],
  controllers: [PerformanceController],
  providers: [PerformanceRepository, PerformanceService],
})
export class HrPerformanceModule {}
