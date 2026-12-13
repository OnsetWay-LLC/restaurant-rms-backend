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

import { CostCenterReportService } from './cost-centers/cost-center-report.service';
import { CostCenterTagsService } from './cost-centers/cost-center-tags.service';
import { CostCentersController } from './cost-centers/cost-centers.controller';
import { CostCentersRepository } from './cost-centers/cost-centers.repository';
import { CostCentersService } from './cost-centers/cost-centers.service';

import { DepreciationService } from './fixed-assets/depreciation.service';
import { DisposalsService } from './fixed-assets/disposals.service';
import { FixedAssetsController } from './fixed-assets/fixed-assets.controller';
import { FixedAssetsRepository } from './fixed-assets/fixed-assets.repository';
import { FixedAssetsService } from './fixed-assets/fixed-assets.service';

import { AccScopeService } from './n7/n7-scope.service';
import { N7JobsService } from './n7/n7-jobs.service';

import { PostingRulesController } from './posting-rules/posting-rules.controller';
import { PostingRulesRepository } from './posting-rules/posting-rules.repository';
import { RulePostingService } from './posting-rules/rule-posting.service';
import { PostingDimensionsHook } from './cost-centers/posting-dimensions.hook';
import { PostingRulesService } from './posting-rules/posting-rules.service';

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
import { IntegrityController } from './integrity/integrity.controller';
import { IntegrityService } from './integrity/integrity.service';
import { ReportsController } from './reports/reports.controller';
import { ReportsRepository } from './reports/reports.repository';
import { ReportsService } from './reports/reports.service';

import { OutputTaxLedgerController } from './tax-ledger/output-tax-ledger.controller';
import { OutputTaxLedgerRepository } from './tax-ledger/output-tax-ledger.repository';
import { OutputTaxLedgerService } from './tax-ledger/output-tax-ledger.service';

import { IncomeTaxController } from './income-tax/income-tax.controller';
import { IncomeTaxRepository } from './income-tax/income-tax.repository';
import { IncomeTaxService } from './income-tax/income-tax.service';
import { TaxReturnsController } from './tax-returns/tax-returns.controller';
import { TaxReturnsRepository } from './tax-returns/tax-returns.repository';
import { TaxReturnsService } from './tax-returns/tax-returns.service';

/* T2_TAX_RETURN: data-driven, multi-country tax return */
import { TaxAdjustmentsService } from './tax-engine/tax-adjustments.service';
import { TaxCustomsService } from './tax-engine/tax-customs.service';
import { TaxEngineRepository } from './tax-engine/tax-engine.repository';
import { TaxFactsService } from './tax-engine/tax-facts.service';
import { TaxFilingController } from './tax-engine/tax-filing.controller';
import { TaxFilingService } from './tax-engine/tax-filing.service';
import { TaxPeriodLockService } from './tax-engine/tax-period-lock.service';
import { TaxRegistersController } from './tax-engine/tax-registers.controller';
import { TaxSetupService } from './tax-engine/tax-setup.service';
import { TaxTemplatesController } from './tax-engine/tax-templates.controller';
import { TaxTemplatesService } from './tax-engine/tax-templates.service';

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
    IntegrityController,
    FinancialStatementsController,
    CashVouchersController,
    PartyLedgerController,
    FxRatesController,
    TaxReturnsController,
    IncomeTaxController,
    TaxTemplatesController,
    TaxRegistersController,
    TaxFilingController,
    OutputTaxLedgerController,
    /* N7_ACC - static routes are declared inside each controller before :id */
    FixedAssetsController,
    PostingRulesController,
    CostCentersController,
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
    IntegrityService,
    ReportsRepository,
    FinancialStatementsService,
    TaxReturnsService,
    TaxReturnsRepository,
    IncomeTaxService,
    IncomeTaxRepository,
    TaxEngineRepository,
    TaxTemplatesService,
    TaxFactsService,
    TaxCustomsService,
    TaxAdjustmentsService,
    TaxSetupService,
    TaxPeriodLockService,
    TaxFilingService,
    OutputTaxLedgerService,
    OutputTaxLedgerRepository,
    CashVouchersService,
    CashVouchersRepository,
    PartyLedgerService,
    PartyLedgerRepository,
    InventoryPostingService,
    SupplierAccountsService,
    FxRepository,
    FxRatesService,
    FxJobsService,
    /* N7_ACC */
    AccScopeService,
    FixedAssetsRepository,
    FixedAssetsService,
    DepreciationService,
    DisposalsService,
    PostingRulesRepository,
    PostingRulesService,
    CostCentersRepository,
    CostCentersService,
    CostCenterTagsService,
    CostCenterReportService,
    N7JobsService,
    /* Z1_GLUE */
    RulePostingService,
    PostingDimensionsHook,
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
    /* N7_ACC: other modules tag lines / post through configurable rules */
    PostingRulesService,
    CostCenterTagsService,
    /* Z1_GLUE: flows try the posting rules through this door */
    RulePostingService,
    /* R2_REPORT_COVERAGE: the report hub reuses the report services */
    ReportsService,
    FinancialStatementsService,
    PartyLedgerService,
    OutputTaxLedgerService,
    TaxReturnsService,
    TaxFilingService,
    TaxPeriodLockService,
    TaxEngineRepository,
  ],
})
export class AccountingModule {}
