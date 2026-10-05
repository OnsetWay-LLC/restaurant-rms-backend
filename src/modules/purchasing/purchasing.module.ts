import { Module } from '@nestjs/common';

import { AuthModule } from '../../auth/auth.module';
import { DatabaseModule } from '../../database/database.module';

import { AccountingModule } from '../accounting/accounting.module';
import { RestaurantModule } from '../organization/restaurant/restaurant.module';

import { SuppliersController } from './suppliers/suppliers.controller';
import { SuppliersRepository } from './suppliers/suppliers.repository';
import { SuppliersService } from './suppliers/suppliers.service';

/*
 * PUR — purchasing. For now only the supplier master (FR-PUR-001,
 * minimal), needed for the per-supplier payable accounts.
 */
@Module({
  imports: [DatabaseModule, AuthModule, RestaurantModule, AccountingModule],

  controllers: [SuppliersController],

  providers: [SuppliersService, SuppliersRepository],
})
export class PurchasingModule {}
