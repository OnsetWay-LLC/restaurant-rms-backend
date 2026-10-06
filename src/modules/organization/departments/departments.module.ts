import { Module } from '@nestjs/common';

import { AuthModule } from '../../../auth/auth.module';
import { DatabaseModule } from '../../../database/database.module';

import { RestaurantModule } from '../restaurant/restaurant.module';

import { DepartmentsController } from './departments.controller';
import { DepartmentsRepository } from './departments.repository';
import { DepartmentsService } from './departments.service';

@Module({
  imports: [DatabaseModule, AuthModule, RestaurantModule],

  controllers: [DepartmentsController],

  providers: [DepartmentsService, DepartmentsRepository],
})
export class DepartmentsModule {}
