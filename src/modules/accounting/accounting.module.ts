import { Module } from '@nestjs/common';

import { AuthModule } from '../../auth/auth.module';
import { DatabaseModule } from '../../database/database.module';

import { NotificationsCoreModule } from '../notifications/notifications-core.module';
import { RestaurantModule } from '../organization/restaurant/restaurant.module';

import { AccountsController } from './accounts/accounts.controller';
import { AccountsRepository } from './accounts/accounts.repository';
import { AccountsService } from './accounts/accounts.service';

import { BookAccessService } from './books/book-access.service';
import { BooksController } from './books/books.controller';
import { BooksRepository } from './books/books.repository';
import { BooksService } from './books/books.service';

import { CashVouchersController } from './cash-vouchers/cash-vouchers.controller';
import { CashVouchersRepository } from './cash-vouchers/cash-vouchers.repository';
import { CashVouchersService } from './cash-vouchers/cash-vouchers.service';

import { DeliveryAccountsService } from './delivery-accounts/delivery-accounts.service';

import { AccSettingsController } from './fiscal/acc-settings.controller';
import { FiscalRepository } from './fiscal/fiscal.repository';
import { FiscalService } from './fiscal/fiscal.service';
import { FiscalYearsController } from './fiscal/fiscal-years.controller';
import { PeriodsController } from './fiscal/periods.controller';
import { YearCloseService } from './fiscal/year-close.service';

import { FxJobsService } from './fx/fx-jobs.service';
import { FxRatesController } from './fx/fx-rates.controller';
import { FxRatesService } from './fx/fx-rates.service';
import { FxRepository } from './fx/fx.repository';

import { InventoryPostingService } from './inventory-posting/inventory-posting.service';
import { SupplierAccountsService } from './inventory-posting/supplier-accounts.service';

import { JournalEntriesController } from './journal-entries/journal-entries.controller';
import { JournalEntriesRepository } from './journal-entries/journal-entries.repository';
import { JournalEntriesService } from './journal-entries/journal-entries.service';
import { PostingService } from './journal-entries/posting.service';

import { MappingsController } from './mappings/mappings.controller';
import { MappingsRepository } from './mappings/mappings.repository';
import { MappingsService } from './mappings/mappings.service';

import { PartyLedgerController } from './party-ledger/party-ledger.controller';
import { PartyLedgerRepository } from './party-ledger/party-ledger.repository';
import { PartyLedgerService } from './party-ledger/party-ledger.service';

import { FinancialStatementsController } from './reports/financial-statements.controller';
import { FinancialStatementsService } from './reports/financial-statements.service';
import { ReportsController } from './reports/reports.controller';
import { ReportsRepository } from './reports/reports.repository';
import { ReportsService } from './reports/reports.service';

import { TaxReturnsController } from './tax-returns/tax-returns.controller';
import { TaxReturnsRepository } from './tax-returns/tax-returns.repository';
import { TaxReturnsService } from './tax-returns/tax-returns.service';

/*
 * ACC — accounting core: chart, mappings (FR-ACC-001..003), journal
 * entries + posting (FR-ACC-004/007/008/009), fiscal periods (FR-ACC-025),
 * general ledger and trial balance (FR-ACC-011/012), automatic inventory
 * postings and supplier payable accounts (phase 3d), exchange rates
 * and multi-currency posting (ACC-FX), one chart per entity — mother
 * and branches — with consolidation (ACC-ENT).
 */
@Module({
  imports: [
    DatabaseModule,
    AuthModule,
    RestaurantModule,
    NotificationsCoreModule,
  ],

  controllers: [
    BooksController,
    AccountsController,
    MappingsController,
    AccSettingsController,
    PeriodsController,
    FiscalYearsController,
    JournalEntriesController,
    ReportsController,
    FinancialStatementsController,
    CashVouchersController,
    PartyLedgerController,
    FxRatesController,
    TaxReturnsController,
  ],

  providers: [
    BooksService,
    BooksRepository,
    BookAccessService,
    DeliveryAccountsService,
    AccountsService,
    AccountsRepository,
    MappingsService,
    MappingsRepository,
    FiscalService,
    FiscalRepository,
    YearCloseService,
    JournalEntriesService,
    JournalEntriesRepository,
    PostingService,
    ReportsService,
    ReportsRepository,
    FinancialStatementsService,
    TaxReturnsService,
    TaxReturnsRepository,
    CashVouchersService,
    CashVouchersRepository,
    PartyLedgerService,
    PartyLedgerRepository,
    InventoryPostingService,
    SupplierAccountsService,
    FxRepository,
    FxRatesService,
    FxJobsService,
  ],

  exports: [
    CashVouchersService,
    JournalEntriesService,
    BooksService,
    DeliveryAccountsService,
    BookAccessService,
    AccountsService,
    MappingsService,
    FiscalService,
    PostingService,
    InventoryPostingService,
    SupplierAccountsService,
    FxRatesService,
  ],
})
export class AccountingModule {}
