import { Module } from '@nestjs/common';

import { AuthModule } from '../../auth/auth.module';
import { DatabaseModule } from '../../database/database.module';

import { RestaurantModule } from '../organization/restaurant/restaurant.module';

import { AccountsController } from './accounts/accounts.controller';
import { AccountsRepository } from './accounts/accounts.repository';
import { AccountsService } from './accounts/accounts.service';

import { MappingsController } from './mappings/mappings.controller';
import { MappingsRepository } from './mappings/mappings.repository';
import { MappingsService } from './mappings/mappings.service';

/*
 * ACC — accounting core (FR-ACC-001..003 in this step).
 */
@Module({
  imports: [DatabaseModule, AuthModule, RestaurantModule],

  controllers: [AccountsController, MappingsController],

  providers: [
    AccountsService,
    AccountsRepository,
    MappingsService,
    MappingsRepository,
  ],

  exports: [AccountsService, MappingsService],
})
export class AccountingModule {}
