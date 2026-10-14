import { Module } from '@nestjs/common';

import { AuthModule } from '../../auth/auth.module';
import { DatabaseModule } from '../../database/database.module';

import { RestaurantModule } from '../organization/restaurant/restaurant.module';

import { TaxConfigService } from './tax-config.service';
import { TaxController } from './tax.controller';
import { TaxGroupLookupService } from './tax-group-lookup.service';
import { TaxRatesService } from './tax-rates.service';
import { TaxRepository } from './tax.repository';

/*
 * TAX — taxes and service charge (SRS هـ-3). Part T-1: setup.
 */
@Module({
  imports: [DatabaseModule, AuthModule, RestaurantModule],
  controllers: [TaxController],
  providers: [
    TaxRepository,
    TaxConfigService,
    TaxRatesService,
    TaxGroupLookupService,
  ],
  exports: [TaxRepository, TaxGroupLookupService],
})
export class TaxModule {}
