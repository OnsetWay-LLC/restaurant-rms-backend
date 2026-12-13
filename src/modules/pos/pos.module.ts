import { Module } from '@nestjs/common';

import { AuthModule } from '../../auth/auth.module';
import { DatabaseModule } from '../../database/database.module';
import { AccountingModule } from '../accounting/accounting.module';
import { CrmModule } from '../crm/crm.module';
import { EinvoicingModule } from '../einvoicing/einvoicing.module';
import { StockMovementsModule } from '../inventory/stock-movements/stock-movements.module';
import { LoyaltyModule } from '../loyalty/loyalty.module';
import { MenuModule } from '../menu/menu.module';
import { PaymentsModule } from '../payments/payments.module';
import { NotificationsCoreModule } from '../notifications/notifications-core.module';
import { RestaurantModule } from '../organization/restaurant/restaurant.module';
import { PromotionsModule } from '../promotions/promotions.module';
import { QualityModule } from '../quality/quality.module';
import { SalesModule } from '../sales/sales.module';
import { TaxModule } from '../tax/tax.module';
import { QrCoreModule } from './qr/qr-core.module';

import {
  PosAuthController,
  PosPinListController,
  PosPinManagementController,
} from './auth/pos-auth.controller';
import { PosAuthService } from './auth/pos-auth.service';
import { PinService } from './common/pin.service';
import { PosIdempotencyService } from './common/pos-idempotency.service';
import { OrderEventsService } from './orders/order-events.service';
import { KitchenService } from './orders/kitchen.service';
import { OrderKitchenService } from './orders/order-kitchen.service';
import { PosStockService } from './orders/pos-stock.service';
import { DiscountPolicyService } from './orders/discount-policy.service';
import { DiscountsService } from './orders/discounts.service';
import {
  DiscountPolicyController,
  KitchenController,
  OrdersController,
  PosBranchSettingsController,
  TablesController,
} from './orders/orders.controllers';
import {
  ChequesController,
  CreditLimitsController,
  InvoicesController,
  OrderPaymentsController,
  RevenueClassesController,
} from './orders/payments.controllers';
import { ChequesService } from './orders/cheques.service';
import { CreditService } from './orders/credit.service';
import {
  OrderRefundsController,
  RefundsController,
} from './orders/refunds.controllers';
import { RefundsService } from './orders/refunds.service';
import {
  OrderReturnsController,
  RefundEffectsController,
  ReturnsAdminController,
} from './returns/returns.controllers';
import { ReturnsAutomationService } from './returns/returns-automation.service';
import { ReturnsJobsService } from './returns/returns-jobs.service';
import { ReturnsOrdersService } from './returns/returns-orders.service';
import { ReturnSettingsService } from './returns/returns-settings.service';
import {
  OrderOpsController,
  PosExtrasController,
  PosStreamController,
  RemoteApprovalController,
  TableOpsController,
  TipsController,
} from './orders/ops.controllers';
import { OrderOpsService } from './orders/order-ops.service';
import { PosExtrasService } from './orders/pos-extras.service';
import { TableOpsService } from './orders/table-ops.service';
import { TipsService } from './orders/tips.service';
import { RemoteApprovalService } from './auth/remote-approval.service';
import { ChequeReportsService } from './orders/cheque-reports.service';
import {
  EmployeeRiskController,
  KitchenArchiveController,
  OrderGapsController,
  TipsPoolController,
} from './orders/gaps.controllers';
import { KitchenArchiveService } from './orders/kitchen-archive.service';
import { OrderGapsService } from './orders/order-gaps.service';
import { OrderUndoService } from './orders/order-undo.service';
import { PosJobsService } from './orders/pos-jobs.service';
import { RiskService } from './orders/risk.service';
import { InvoicesService } from './orders/invoices.service';
import { PaymentsService } from './orders/payments.service';
import { OrdersService } from './orders/orders.service';
import { PosMenuService } from './orders/pos-menu.service';
import { PosStaffService } from './orders/pos-staff.service';
import { PosGiftsService } from './orders/pos-gifts.service';
import { PosPromotionsService } from './orders/pos-promotions.service';
import { PosRewardsService } from './orders/pos-rewards.service';
import { PosQrNotifyService } from './orders/pos-qr-notify.service';
import { TablesService } from './orders/tables.service';
import { KitchenAckService } from './orders/kitchen-ack.service';
import { LineOpsService } from './orders/line-ops.service';
import { PostSendHooksService } from './orders/post-send-hooks.service';
import { WaveCatalogService } from './orders/wave-catalog.service';
import {
  WaveCatalogController,
  WaveKitchenController,
  WaveOrdersController,
  WaveStreamController,
} from './orders/wave.controllers';
import { WaveJobsService } from './orders/wave-jobs.service';
import {
  CashMovementsController,
  CashSessionsController,
  SesPolicyController,
  ShiftsController,
} from './sessions/ses.controllers';
import {
  BusinessDaysController,
  CashHandoversController,
} from './sessions/ses-day.controllers';
import { SesDayService } from './sessions/ses-day.service';
import {
  SesLockedExceptionsController,
  SesPeriodsController,
  SesSettlementsController,
} from './sessions/ses-periods.controllers';
import { SesPeriodsService } from './sessions/ses-periods.service';
import { SesSettlementsService } from './sessions/ses-settlements.service';
import { SesHandoverService } from './sessions/ses-handover.service';
import { SesCashService } from './sessions/ses-cash.service';
import { SesPolicyService } from './sessions/ses-policy.service';
import { SesShiftsService } from './sessions/ses-shifts.service';
import {
  TerminalPairingController,
  KioskLinkController,
} from './terminals/terminal-pairing.controller';
import { TerminalsController } from './terminals/terminals.controller';
import { TerminalsService } from './terminals/terminals.service';

/* POS — terminals and PIN sign-in (POS-0), work periods and cash sessions (SES-1). */
@Module({
  imports: [
    DatabaseModule,
    AuthModule,
    RestaurantModule,
    MenuModule,
    TaxModule,
    StockMovementsModule,
    AccountingModule,
    CrmModule,
    NotificationsCoreModule,
    QrCoreModule,
    LoyaltyModule,
    PromotionsModule,
    SalesModule,
    EinvoicingModule,
    QualityModule,
    PaymentsModule,
  ],
  controllers: [
    TerminalPairingController,
    KioskLinkController,
    TerminalsController,
    PosAuthController,
    PosPinListController,
    PosPinManagementController,
    /* ShiftsController last: its ":shiftId" routes must not shadow the others */
    SesPolicyController,
    CashSessionsController,
    CashMovementsController,
    BusinessDaysController,
    CashHandoversController,
    /* W3: before ShiftsController (its ":shiftId" route would shadow these) */
    SesPeriodsController,
    SesLockedExceptionsController,
    SesSettlementsController,
    OrdersController,
    TablesController,
    DiscountPolicyController,
    KitchenController,
    PosBranchSettingsController,
    OrderPaymentsController,
    InvoicesController,
    RevenueClassesController,
    ChequesController,
    CreditLimitsController,
    OrderRefundsController,
    RefundsController,
    OrderOpsController,
    TableOpsController,
    RemoteApprovalController,
    TipsController,
    PosExtrasController,
    PosStreamController,
    OrderGapsController,
    EmployeeRiskController,
    KitchenArchiveController,
    TipsPoolController,
    WaveOrdersController,
    WaveKitchenController,
    WaveCatalogController,
    WaveStreamController,
    /* N4_RET: before ShiftsController (its ":shiftId" route) */
    OrderReturnsController,
    RefundEffectsController,
    ReturnsAdminController,
    ShiftsController,
  ],
  providers: [
    TerminalsService,
    PinService,
    PosAuthService,
    PosIdempotencyService,
    SesPolicyService,
    SesShiftsService,
    SesCashService,
    SesDayService,
    SesHandoverService,
    SesPeriodsService,
    SesSettlementsService,
    OrderEventsService,
    PosMenuService,
    PosStaffService,
    OrdersService,
    TablesService,
    DiscountPolicyService,
    DiscountsService,
    KitchenService,
    PosStockService,
    OrderKitchenService,
    InvoicesService,
    PaymentsService,
    CreditService,
    ChequesService,
    RefundsService,
    OrderOpsService,
    TableOpsService,
    TipsService,
    PosExtrasService,
    RemoteApprovalService,
    ChequeReportsService,
    KitchenArchiveService,
    OrderUndoService,
    OrderGapsService,
    RiskService,
    PosJobsService,
    PosPromotionsService,
    PosRewardsService,
    PosGiftsService,
    PosQrNotifyService,
    PostSendHooksService,
    KitchenAckService,
    LineOpsService,
    WaveCatalogService,
    WaveJobsService,
    ReturnSettingsService,
    ReturnsAutomationService,
    ReturnsOrdersService,
    ReturnsJobsService,
  ],
  exports: [
    TerminalsService,
    PosAuthService,
    PinService,
    SesShiftsService,
    SesCashService,
    OrdersService,
    OrderKitchenService,
    KitchenService,
    PaymentsService,
    ReturnsAutomationService,
  ],
})
export class PosModule {}
