import { Module } from '@nestjs/common';
import { RestaurantModule } from './restaurant/restaurant.module';
import { BranchesModule } from './branches/branches.module';
import { DepartmentsModule } from './departments/departments.module';

@Module({
  imports: [RestaurantModule, BranchesModule, DepartmentsModule],
})
export class OrganizationModule {}
