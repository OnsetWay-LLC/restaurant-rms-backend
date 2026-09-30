import { Module } from '@nestjs/common';

import { AuthModule } from '../../../auth/auth.module';
import { DatabaseModule } from '../../../database/database.module';

import { RestaurantModule } from '../../organization/restaurant/restaurant.module';

import { EmployeesController } from './employees.controller';
import { EmployeesRepository } from './employees.repository';
import { EmployeesService } from './employees.service';

@Module({
  imports: [DatabaseModule, AuthModule, RestaurantModule],

  controllers: [EmployeesController],

  providers: [EmployeesService, EmployeesRepository],

  exports: [EmployeesService],
})
export class EmployeesModule {}
