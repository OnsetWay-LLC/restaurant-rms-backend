import { Module } from '@nestjs/common';

import { AuthModule } from '../../auth/auth.module';
import { DatabaseModule } from '../../database/database.module';

import { NotificationsCoreModule } from '../notifications/notifications-core.module';
import { RestaurantModule } from '../organization/restaurant/restaurant.module';

import { TaxConfigService } from './tax-config.service';
import { TaxController } from './tax.controller';
import { TaxEngineController } from './tax-engine.controller';
import { TaxEngineRepository } from './tax-engine.repository';
import { TaxEngineService } from './tax-engine.service';
import { TaxExemptionsController } from './tax-exemptions.controller';
import { TaxExemptionsRepository } from './tax-exemptions.repository';
import { TaxExemptionsService } from './tax-exemptions.service';
import { TaxGroupLookupService } from './tax-group-lookup.service';
import { TaxRatesService } from './tax-rates.service';
import { TaxRepository } from './tax.repository';

/*
 * TAX — taxes and service charge (SRS هـ-3). Part T-1: setup.
 */
@Module({
  imports: [
    DatabaseModule,
    AuthModule,
    RestaurantModule,
    NotificationsCoreModule,
  ],
  controllers: [TaxController, TaxEngineController, TaxExemptionsController],
  providers: [
    TaxRepository,
    TaxConfigService,
    TaxRatesService,
    TaxGroupLookupService,
    TaxEngineRepository,
    TaxEngineService,
    TaxExemptionsRepository,
    TaxExemptionsService,
  ],
  exports: [
    TaxRepository,
    TaxConfigService,
    TaxGroupLookupService,
    TaxEngineService,
  ],
})
export class TaxModule {}
