import { Module } from '@nestjs/common';

import { AuthModule } from '../../../auth/auth.module';
import { DatabaseModule } from '../../../database/database.module';

import { NotificationsCoreModule } from '../../notifications/notifications-core.module';
import { RestaurantModule } from '../../organization/restaurant/restaurant.module';
import { StockMovementsModule } from '../stock-movements/stock-movements.module';
import { SupplyLinksCoreModule } from '../warehouse-supply-links/supply-links-core.module';

import { VoucherTypesService } from './voucher-types.service';
import { VouchersController } from './vouchers.controller';
import { VouchersRepository } from './vouchers.repository';
import { VouchersService } from './vouchers.service';

/*
 * Inventory in / out vouchers (inv_vouchers) and voucher types.
 */
@Module({
  imports: [
    DatabaseModule,
    AuthModule,
    RestaurantModule,
    StockMovementsModule,
    NotificationsCoreModule,
    SupplyLinksCoreModule,
  ],

  controllers: [VouchersController],

  providers: [VoucherTypesService, VouchersService, VouchersRepository],
})
export class InventoryVouchersModule {}
