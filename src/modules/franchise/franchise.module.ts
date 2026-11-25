import { Module } from '@nestjs/common';

import { AuthModule } from '../../auth/auth.module';
import { DatabaseModule } from '../../database/database.module';
import { AccountingModule } from '../accounting/accounting.module';
import { RestaurantModule } from '../organization/restaurant/restaurant.module';
import { SystemToolsModule } from '../system-tools/system-tools.module';

import { FranchiseController } from './franchise.controller';
import { FranchiseService } from './franchise.service';

@Module({
  imports: [
    DatabaseModule,
    AuthModule,
    RestaurantModule,
    AccountingModule,
    SystemToolsModule,
  ],
  controllers: [FranchiseController],
  providers: [FranchiseService],
})
export class FranchiseModule {}
