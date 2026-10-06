import { Module } from '@nestjs/common';

import { AuthModule } from '../../../auth/auth.module';
import { DatabaseModule } from '../../../database/database.module';

import { RestaurantModule } from '../../organization/restaurant/restaurant.module';

import { ContractsController } from './contracts.controller';
import { ContractsRepository } from './contracts.repository';
import { ContractsService } from './contracts.service';

@Module({
  imports: [DatabaseModule, AuthModule, RestaurantModule],

  controllers: [ContractsController],

  providers: [ContractsService, ContractsRepository],
})
export class HrContractsModule {}
