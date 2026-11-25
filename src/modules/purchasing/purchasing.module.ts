import { Module } from '@nestjs/common';
import { PaymentsModule } from '../payments/payments.module';

import { AuthModule } from '../../auth/auth.module';
import { DatabaseModule } from '../../database/database.module';

import { AccountingModule } from '../accounting/accounting.module';
import { ApprovalsCoreModule } from '../approvals/approvals-core.module';
import { StockMovementsModule } from '../inventory/stock-movements/stock-movements.module';
import { SupplyLinksCoreModule } from '../inventory/warehouse-supply-links/supply-links-core.module';
import { NotificationsCoreModule } from '../notifications/notifications-core.module';
import { RestaurantModule } from '../organization/restaurant/restaurant.module';
import { QualityModule } from '../quality/quality.module';
import { TaxModule } from '../tax/tax.module';
import { UomModule } from '../uom/uom.module';

import { PurchaseEventsService } from './common/document-events.service';
import { PurchasingJobsService } from './common/purchasing-jobs.service';
import { IdempotencyService } from './common/idempotency.service';
import { PurchaseNumbersService } from './common/document-numbers.service';
import { PurchaseOrderStatusService } from './common/order-status.service';
import { PurchaseSettingsController } from './common/purchase-settings.controller';
import { PurchaseSettingsService } from './common/purchase-settings.service';
import { PurchaseBarcodesController } from './barcodes/purchase-barcodes.controller';
import { PurchaseBarcodesService } from './barcodes/purchase-barcodes.service';
import { PurchaseTaxService } from './common/purchase-tax.service';
import { DebitNotesController } from './debit-notes/debit-notes.controller';
import { DebitNotesService } from './debit-notes/debit-notes.service';
import { ReturnSuggestionsController } from './return-suggestions/return-suggestions.controller';
import { ReturnSuggestionsService } from './return-suggestions/return-suggestions.service';
import { SupplierAlertsController } from './supplier-items/supplier-alerts.controller';
import { SupplierScoreSnapshotsService } from './supplier-items/supplier-score-snapshots.service';
import { SupplierItemsController } from './supplier-items/supplier-items.controller';
import { SupplierItemsService } from './supplier-items/supplier-items.service';
import { SupplierScoringService } from './supplier-items/supplier-scoring.service';
import { UnlinkedReturnsService } from './returns/unlinked-returns.service';
import { ItemWeightsController } from './landed-cost/item-weights.controller';
import { ItemWeightsService } from './landed-cost/item-weights.service';
import { LandedCostController } from './landed-cost/landed-cost.controller';
import { LandedCostService } from './landed-cost/landed-cost.service';
import { PurchaseInvoicesController } from './invoices/purchase-invoices.controller';
import { PurchaseInvoicesRepository } from './invoices/purchase-invoices.repository';
import { PurchaseInvoicesService } from './invoices/purchase-invoices.service';
import { InvoiceMatchService } from './invoices/invoice-match.service';
import { PurchaseOrdersController } from './orders/purchase-orders.controller';
import { PurchaseOrdersRepository } from './orders/purchase-orders.repository';
import { PurchaseOrdersService } from './orders/purchase-orders.service';
import { SupplierPaymentsController } from './payments/supplier-payments.controller';
import { SupplierPaymentsService } from './payments/supplier-payments.service';
import { GoodsReceiptsController } from './receipts/goods-receipts.controller';
import { GoodsReceiptsRepository } from './receipts/goods-receipts.repository';
import { GoodsReceiptsService } from './receipts/goods-receipts.service';
import { PurchaseReportsController } from './reports/purchase-reports.controller';
import { PurchaseReportsService } from './reports/purchase-reports.service';
import { PurchaseRequestsController } from './requests/purchase-requests.controller';
import { PurchaseRequestsRepository } from './requests/purchase-requests.repository';
import { PurchaseRequestsService } from './requests/purchase-requests.service';
import { MailModule } from '../../mail/mail.module';
import { SupplierStatementsController } from './statements/supplier-statements.controller';
import { SupplierStatementsService } from './statements/supplier-statements.service';
import { RfqAttachmentsService } from './rfq/rfq-attachments.service';
import { RfqInvitationsService } from './rfq/rfq-invitations.service';
import { RfqPublicController } from './rfq/rfq-public.controller';
import { RfqsController } from './rfq/rfqs.controller';
import { RfqsRepository } from './rfq/rfqs.repository';
import { RfqsService } from './rfq/rfqs.service';
import { SupplierReturnsController } from './returns/supplier-returns.controller';
import { SupplierReturnsRepository } from './returns/supplier-returns.repository';
import { SupplierReturnsReverseService } from './returns/supplier-returns-reverse.service';
import { SupplierReturnsService } from './returns/supplier-returns.service';
import { SuppliersController } from './suppliers/suppliers.controller';
import { SuppliersRepository } from './suppliers/suppliers.repository';
import { SuppliersService } from './suppliers/suppliers.service';

/*
 * PUR — purchasing: suppliers, purchase requests, RFQs, purchase orders,
 * goods receipts, supplier invoices (3-way match), supplier payments,
 * returns, reports and settings.
 */
@Module({
  imports: [
    DatabaseModule,
    AuthModule,
    RestaurantModule,
    AccountingModule,
    TaxModule,
    ApprovalsCoreModule,
    StockMovementsModule,
    SupplyLinksCoreModule,
    NotificationsCoreModule,
    UomModule,
    MailModule,
    QualityModule,
    PaymentsModule,
  ],

  controllers: [
    SuppliersController,
    SupplierItemsController,
    PurchaseBarcodesController,
    SupplierAlertsController,
    ReturnSuggestionsController,
    ItemWeightsController,
    DebitNotesController,
    LandedCostController,
    PurchaseSettingsController,
    PurchaseRequestsController,
    RfqsController,
    RfqPublicController,
    SupplierStatementsController,
    PurchaseOrdersController,
    GoodsReceiptsController,
    PurchaseInvoicesController,
    SupplierPaymentsController,
    SupplierReturnsController,
    PurchaseReportsController,
  ],

  providers: [
    SuppliersService,
    SuppliersRepository,
    SupplierItemsService,
    PurchaseBarcodesService,
    SupplierScoringService,
    SupplierScoreSnapshotsService,
    ReturnSuggestionsService,
    ItemWeightsService,
    PurchasingJobsService,
    DebitNotesService,
    LandedCostService,
    UnlinkedReturnsService,
    PurchaseNumbersService,
    IdempotencyService,
    PurchaseEventsService,
    PurchaseSettingsService,
    PurchaseTaxService,
    PurchaseOrderStatusService,
    PurchaseRequestsService,
    PurchaseRequestsRepository,
    RfqsService,
    RfqInvitationsService,
    RfqAttachmentsService,
    SupplierStatementsService,
    RfqsRepository,
    PurchaseOrdersService,
    PurchaseOrdersRepository,
    GoodsReceiptsService,
    GoodsReceiptsRepository,
    InvoiceMatchService,
    PurchaseInvoicesService,
    PurchaseInvoicesRepository,
    SupplierPaymentsService,
    SupplierReturnsService,
    SupplierReturnsReverseService,
    SupplierReturnsRepository,
    PurchaseReportsService,
  ],

  /* approvals dispatches approve / reject to these */
  exports: [
    PurchaseBarcodesService,
    PurchaseRequestsService,
    PurchaseOrdersService,
    PurchaseInvoicesService,
  ],
})
export class PurchasingModule {}
