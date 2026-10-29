import { Module } from '@nestjs/common';

import { AuthModule } from '../../auth/auth.module';
import { DatabaseModule } from '../../database/database.module';

import { InventoryStockCountsModule } from '../inventory/stock-counts/stock-counts.module';
import { InventoryVouchersModule } from '../inventory/vouchers/vouchers.module';
import { RestaurantModule } from '../organization/restaurant/restaurant.module';
import { PurchasingModule } from '../purchasing/purchasing.module';
import { TransfersModule } from '../transfers/transfers.module';

import { ApprovalsCoreModule } from './approvals-core.module';
import { ApprovalsController } from './approvals.controller';

/*
 * APR — /approvals: setup, inbox, approve / reject of any document.
 */
@Module({
  imports: [
    DatabaseModule,
    AuthModule,
    RestaurantModule,
    ApprovalsCoreModule,
    InventoryVouchersModule,
    TransfersModule,
    InventoryStockCountsModule,
    PurchasingModule,
  ],

  controllers: [ApprovalsController],
})
export class ApprovalsModule {}
