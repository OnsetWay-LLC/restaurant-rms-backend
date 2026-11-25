import { Module } from '@nestjs/common';

import { AuthModule } from '../../auth/auth.module';
import { DatabaseModule } from '../../database/database.module';
import { RestaurantModule } from '../organization/restaurant/restaurant.module';

import { GlueController } from './glue.controller';
import { GlueStatusService } from './glue-status.service';

/* Z1_GLUE: admin API of the cross-module wiring (settings, health status, branch cost-centre map). */
@Module({
  imports: [DatabaseModule, AuthModule, RestaurantModule],
  controllers: [GlueController],
  providers: [GlueStatusService],
})
export class GlueModule {}
