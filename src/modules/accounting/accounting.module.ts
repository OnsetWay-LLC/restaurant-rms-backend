import { Module } from '@nestjs/common';

import { AuthModule } from '../../auth/auth.module';
import { DatabaseModule } from '../../database/database.module';

import { RestaurantModule } from '../organization/restaurant/restaurant.module';

import { AccountsController } from './accounts/accounts.controller';
import { AccountsRepository } from './accounts/accounts.repository';
import { AccountsService } from './accounts/accounts.service';

import { AccSettingsController } from './fiscal/acc-settings.controller';
import { FiscalRepository } from './fiscal/fiscal.repository';
import { FiscalService } from './fiscal/fiscal.service';
import { PeriodsController } from './fiscal/periods.controller';

import { JournalEntriesController } from './journal-entries/journal-entries.controller';
import { JournalEntriesRepository } from './journal-entries/journal-entries.repository';
import { JournalEntriesService } from './journal-entries/journal-entries.service';
import { PostingService } from './journal-entries/posting.service';

import { MappingsController } from './mappings/mappings.controller';
import { MappingsRepository } from './mappings/mappings.repository';
import { MappingsService } from './mappings/mappings.service';

import { ReportsController } from './reports/reports.controller';
import { ReportsRepository } from './reports/reports.repository';
import { ReportsService } from './reports/reports.service';

/*
 * ACC — accounting core: chart, mappings (FR-ACC-001..003), journal
 * entries + posting (FR-ACC-004/007/008/009), fiscal periods (FR-ACC-025),
 * general ledger and trial balance (FR-ACC-011/012).
 */
@Module({
  imports: [DatabaseModule, AuthModule, RestaurantModule],

  controllers: [
    AccountsController,
    MappingsController,
    AccSettingsController,
    PeriodsController,
    JournalEntriesController,
    ReportsController,
  ],

  providers: [
    AccountsService,
    AccountsRepository,
    MappingsService,
    MappingsRepository,
    FiscalService,
    FiscalRepository,
    JournalEntriesService,
    JournalEntriesRepository,
    PostingService,
    ReportsService,
    ReportsRepository,
  ],

  exports: [AccountsService, MappingsService, FiscalService, PostingService],
})
export class AccountingModule {}
