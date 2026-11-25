import { Module } from '@nestjs/common';

import { AuthModule } from '../../auth/auth.module';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';
import { DatabaseModule } from '../../database/database.module';
import { RestaurantModule } from '../organization/restaurant/restaurant.module';

import { DashboardController } from './dashboard.controller';
import { DashboardService } from './dashboard.service';

/* Read-only KPI endpoints over the existing POS / session / inventory tables. */
@Module({
  imports: [DatabaseModule, AuthModule, RestaurantModule],
  controllers: [DashboardController],
  providers: [DashboardService, JwtAuthGuard, PermissionGuard],
})
export class DashboardModule {}
