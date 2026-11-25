import { Module } from '@nestjs/common';

import { AuthModule } from '../../auth/auth.module';
import { DatabaseModule } from '../../database/database.module';
import { MailModule } from '../../mail/mail.module';
import { AccountingModule } from '../accounting/accounting.module';
import { EinvoiceSalGateway } from '../einvoicing/einvoice-sal.gateway';
import { EinvoicingModule } from '../einvoicing/einvoicing.module';
import { StockMovementsModule } from '../inventory/stock-movements/stock-movements.module';
import { NotificationsCoreModule } from '../notifications/notifications-core.module';
import { RestaurantModule } from '../organization/restaurant/restaurant.module';
import { TaxModule } from '../tax/tax.module';

import { AllocationsController } from './allocations/allocations.controller';
import { AllocationsService } from './allocations/allocations.service';
import {
  SalAlertsController,
  SalSettingsController,
} from './collections/collections.controller';
import { SalJobsService } from './collections/sal-jobs.service';
import { SalAlertsService } from './common/sal-alerts.service';
import { SalAuditService } from './common/sal-audit.service';
import { SalIdempotencyService } from './common/sal-idempotency.service';
import { SalLedgerService } from './common/sal-ledger.service';
import { SalNumbersService } from './common/sal-numbers.service';
import { SalPermsService } from './common/sal-perms.service';
import { SalSettingsService } from './common/sal-settings.service';
import { ContractsController } from './contracts/contracts.controller';
import { ContractsService } from './contracts/contracts.service';
import { CreditNotesController } from './credit-notes/credit-notes.controller';
import { CreditNotesService } from './credit-notes/credit-notes.service';
import { SalCreditService } from './customers/credit.service';
import { SalCustomersController } from './customers/customers.controller';
import { SalCustomersService } from './customers/customers.service';
import { SalHouseAccountService } from './customers/house-account.service';
import { DocumentsController } from './documents/documents.controller';
import { DocumentsService } from './documents/documents.service';
import {
  SAL_CTR_GATEWAY,
  SAL_EINVOICE_GATEWAY,
  SAL_STATEMENT_MAILER,
  TableCtrContractGateway,
} from './gateways/sal-gateways';
import { SmtpStatementMailer } from './gateways/smtp-statement-mailer';
import { InvoiceBalanceService } from './invoices/invoice-balance.service';
import { SalInvoicesController } from './invoices/invoices.controller';
import { SalInvoicesService } from './invoices/invoices.service';
import { SalesStockService } from './invoices/sales-stock.service';
import { PriceAgreementsController } from './pricing/price-agreements.controller';
import { PriceAgreementsService } from './pricing/price-agreements.service';
import { AgingService } from './reports/aging.service';
import { AnalyticsService } from './reports/analytics.service';
import { SalesReportsController } from './reports/reports.controller';
import { StatementsService } from './reports/statements.service';
import { PaymentVouchersService } from './vouchers/payment-vouchers.service';
import { ReceiptVouchersService } from './vouchers/receipt-vouchers.service';
import { VoucherTypesService } from './vouchers/voucher-types.service';
import {
  PaymentVouchersController,
  ReceiptVouchersController,
  VoucherTypesController,
} from './vouchers/vouchers.controller';

/*
 * SAL — corporate customers, credit sales, sales documents and vouchers.
 * Providers of the three gateways (e-invoice, CTR, statement mail) have safe
 * defaults; replace the useClass when the real integrations exist.
 */
@Module({
  imports: [
    DatabaseModule,
    AuthModule,
    RestaurantModule,
    AccountingModule,
    TaxModule,
    NotificationsCoreModule,
    EinvoicingModule,
    MailModule,
    StockMovementsModule,
  ],
  controllers: [
    SalCustomersController,
    PriceAgreementsController,
    SalInvoicesController,
    DocumentsController,
    CreditNotesController,
    VoucherTypesController,
    ReceiptVouchersController,
    PaymentVouchersController,
    AllocationsController,
    ContractsController,
    SalesReportsController,
    SalAlertsController,
    SalSettingsController,
  ],
  providers: [
    SalAuditService,
    SalAlertsService,
    SalIdempotencyService,
    SalLedgerService,
    SalNumbersService,
    SalPermsService,
    SalSettingsService,
    SalCreditService,
    SalCustomersService,
    SalHouseAccountService,
    PriceAgreementsService,
    InvoiceBalanceService,
    SalInvoicesService,
    SalesStockService,
    DocumentsService,
    CreditNotesService,
    VoucherTypesService,
    ReceiptVouchersService,
    PaymentVouchersService,
    AllocationsService,
    ContractsService,
    StatementsService,
    AgingService,
    AnalyticsService,
    SalJobsService,
    { provide: SAL_EINVOICE_GATEWAY, useExisting: EinvoiceSalGateway },
    { provide: SAL_CTR_GATEWAY, useClass: TableCtrContractGateway },
    { provide: SAL_STATEMENT_MAILER, useClass: SmtpStatementMailer },
  ],
  exports: [SalHouseAccountService, SalCreditService, SalInvoicesService],
})
export class SalesModule {}
