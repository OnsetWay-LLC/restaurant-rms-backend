import { Module } from '@nestjs/common';

import { AuthModule } from '../../../auth/auth.module';
import { DatabaseModule } from '../../../database/database.module';

import { AccountingModule } from '../../accounting/accounting.module';
import { UomModule } from '../../uom/uom.module';

import { VouchersRepository } from '../vouchers/vouchers.repository';

import { MovementVoucherService } from './movement-voucher.service';
import { StockMovementsController } from './stock-movements.controller';
import { StockMovementsRepository } from './stock-movements.repository';
import { StockMovementsService } from './stock-movements.service';
import { RestaurantModule } from '../../organization/restaurant/restaurant.module';
import { InventoryReorderModule } from '../reorder/reorder.module';
import { SupplyLinksCoreModule } from '../warehouse-supply-links/supply-links-core.module';

@Module({
  imports: [
    DatabaseModule,
    AuthModule,
    UomModule,
    RestaurantModule,
    AccountingModule,
    InventoryReorderModule,
    SupplyLinksCoreModule,
  ],

  controllers: [StockMovementsController],

  providers: [
    StockMovementsService,
    StockMovementsRepository,
    MovementVoucherService,
    VouchersRepository,
  ],

  exports: [StockMovementsService],
})
export class StockMovementsModule {}
