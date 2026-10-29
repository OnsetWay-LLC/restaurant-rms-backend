import { Module } from '@nestjs/common';

import { AuthModule } from '../../auth/auth.module';
import { DatabaseModule } from '../../database/database.module';

import { ApprovalsCoreModule } from '../approvals/approvals-core.module';
import { NotificationsCoreModule } from '../notifications/notifications-core.module';
import { RestaurantModule } from '../organization/restaurant/restaurant.module';
import { StockMovementsModule } from '../inventory/stock-movements/stock-movements.module';
import { SupplyLinksCoreModule } from '../inventory/warehouse-supply-links/supply-links-core.module';
import { UomModule } from '../uom/uom.module';

import { TransferReportsService } from './transfer-reports.service';
import { TransferVouchersService } from './transfer-vouchers.service';
import { TransfersController } from './transfers.controller';
import { TransfersRepository } from './transfers.repository';
import { TransfersService } from './transfers.service';

/*
 * TRF — transfers between warehouses by vouchers.
 */
@Module({
  imports: [
    DatabaseModule,
    AuthModule,
    RestaurantModule,
    UomModule,
    StockMovementsModule,
    NotificationsCoreModule,
    SupplyLinksCoreModule,
    ApprovalsCoreModule,
  ],

  controllers: [TransfersController],

  providers: [
    TransfersService,
    TransferVouchersService,
    TransferReportsService,
    TransfersRepository,
  ],

  exports: [TransfersService],
})
export class TransfersModule {}
