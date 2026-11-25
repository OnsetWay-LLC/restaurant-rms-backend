import { Module } from '@nestjs/common';
import { RestaurantModule } from './restaurant/restaurant.module';
import { BranchesModule } from './branches/branches.module';
import { DepartmentsModule } from './departments/departments.module';
import { OrgExtModule } from './ext/org-ext.module';

@Module({
  imports: [RestaurantModule, BranchesModule, DepartmentsModule, OrgExtModule],
})
export class OrganizationModule {}
