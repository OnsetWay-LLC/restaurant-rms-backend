import { Module } from '@nestjs/common';
import { RestaurantModule } from './restaurant/restaurant.module';
import { BranchesModule } from './branches/branches.module';

@Module({
  imports: [RestaurantModule, BranchesModule],
})
export class OrganizationModule {}
