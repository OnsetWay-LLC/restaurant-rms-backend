import { Module } from '@nestjs/common';

import { AuthModule } from '../../auth/auth.module';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';
import { DatabaseModule } from '../../database/database.module';
import { RestaurantModule } from '../organization/restaurant/restaurant.module';
import { TaxModule } from '../tax/tax.module';

import { GuidesController } from './guides.controller';
import { GuidesService } from './guides.service';
import { SetupStatusService } from './setup-status.service';

@Module({
  imports: [DatabaseModule, AuthModule, RestaurantModule, TaxModule],
  controllers: [GuidesController],
  providers: [GuidesService, SetupStatusService, JwtAuthGuard, PermissionGuard],
})
export class GuidesModule {}
