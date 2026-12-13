import { Module } from '@nestjs/common';

import { AuthModule } from '../../auth/auth.module';
import { DatabaseModule } from '../../database/database.module';
import { CrmModule } from '../crm/crm.module';
import { LoyaltyModule } from '../loyalty/loyalty.module';
import { MenuModule } from '../menu/menu.module';
import { RestaurantModule } from '../organization/restaurant/restaurant.module';
import { PosModule } from '../pos/pos.module';
import { QrCoreModule } from '../pos/qr/qr-core.module';
import { QrModule } from '../pos/qr/qr.module';
import { PromotionsModule } from '../promotions/promotions.module';

import { DrcAccountService } from './drc-account.service';
import {
  DrcAdminController,
  DrcServiceCallsController,
} from './drc-admin.controller';
import { DrcAuthService } from './drc-auth.service';
import {
  DrcBranchHoursController,
  DrcBranchInfoPublicController,
} from './drc-branch-info.controller';
import { DrcBranchInfoService } from './drc-branch-info.service';
import { DrcCartService } from './drc-cart.service';
import { DrcCombosService } from './drc-combos.service';
import { DrcCoverageService } from './drc-coverage.service';
import { DrcGlueController } from './drc-glue.controller';
import { DrcJobsService } from './drc-jobs.service';
import { DrcMenuService } from './drc-menu.service';
import {
  DrcN8AdminController,
  DrcN8PublicController,
} from './drc-n8.controllers';
import { DrcN8JobsService } from './drc-n8-jobs.service';
import { DrcOrdersService } from './drc-orders.service';
import { DrcPaymentPostingService } from './drc-payment-posting.service';
import { DrcPosAcceptService } from './drc-pos-accept.service';
import { DrcPosBridgeService } from './drc-pos-bridge.service';
import {
  DrcOrderAcceptLinkController,
  DrcPosOnlineController,
} from './drc-pos-online.controller';
import { DrcPublicController } from './drc-public.controller';
import { DrcPushService } from './drc-push.service';
import { DrcQrPublicController } from './drc-qr-public.controller';
import { DrcReservationTablesService } from './drc-reservation-tables.service';
import { DrcReservationsService } from './drc-reservations.service';
import { DrcUnpaidOrdersService } from './drc-unpaid-orders.service';
import { DrcServiceCallsService } from './drc-service-calls.service';
import { DrcSessionGuard, DrcCustomerGuard } from './drc-session.guard';
import { DrcSocialService } from './drc-social.service';
import { DrcSettingsService } from './drc-settings.service';
import { PayDrcGatewayAdapter } from '../payments/bridge/drc-payment-gateway.adapter';
import { PaymentsModule } from '../payments/payments.module';
import { DrcOnlinePaymentController } from './drc-online-payment.controller';
import { DrcOnlinePaymentService } from './drc-online-payment.service';
import { DRC_OTP_PROVIDER, DRC_PAYMENT_GATEWAY } from './drc.constants';
import { NotificationsCoreModule } from '../notifications/notifications-core.module';
import { PushDispatcherService } from '../notifications/channels/push-dispatcher.service';
import { TaxModule } from '../tax/tax.module';
import {
  DRC_PUSH_PROVIDER,
  DRC_SOCIAL_PROVIDER,
  MockSocialLoginProvider,
} from './providers/drc-n8-providers';
import { MockOtpProvider } from './providers/drc-providers';

/*
 * C1_DRC - direct channels: the public customer API (menu, OTP / guest
 * sessions, cart + quote, checkout COD / online, address book, history,
 * reorder, favourites, coverage, loyalty, offers, SEO, reservations) and the
 * table service-call feature. Import this module in AppModule (one line).
 * Providers: swap the two useClass lines for real adapters (see NOTES.md).
 */
@Module({
  imports: [
    DatabaseModule,
    AuthModule,
    RestaurantModule,
    CrmModule,
    LoyaltyModule,
    MenuModule,
    PromotionsModule,
    PosModule,
    QrCoreModule,
    QrModule,
    PaymentsModule,
    NotificationsCoreModule,
    TaxModule,
  ],
  controllers: [
    DrcPublicController,
    DrcOnlinePaymentController,
    DrcQrPublicController,
    DrcAdminController,
    DrcPosOnlineController,
    DrcBranchInfoPublicController,
    DrcBranchHoursController,
    DrcOrderAcceptLinkController,
    DrcGlueController,
    DrcServiceCallsController,
    DrcN8PublicController,
    DrcN8AdminController,
  ],
  providers: [
    DrcSettingsService,
    DrcAuthService,
    DrcSessionGuard,
    DrcCustomerGuard,
    DrcMenuService,
    DrcCoverageService,
    DrcCartService,
    DrcPosBridgeService,
    DrcPosAcceptService,
    DrcBranchInfoService,
    DrcOrdersService,
    DrcAccountService,
    DrcReservationsService,
    DrcServiceCallsService,
    DrcJobsService,
    DrcCombosService,
    DrcPushService,
    DrcSocialService,
    DrcPaymentPostingService,
    DrcN8JobsService,
    /* Z1_GLUE */
    DrcReservationTablesService,
    DrcUnpaidOrdersService,
    /* Z2_FIN: real FCM / APNs adapters behind the dispatcher (log-only until a channel is configured) */
    { provide: DRC_PUSH_PROVIDER, useExisting: PushDispatcherService },
    { provide: DRC_SOCIAL_PROVIDER, useClass: MockSocialLoginProvider },
    { provide: DRC_OTP_PROVIDER, useClass: MockOtpProvider },
    /* N1_PAY: the real payment layer (mock provider keeps the tok_success / tok_declined tokens) */
    { provide: DRC_PAYMENT_GATEWAY, useExisting: PayDrcGatewayAdapter },
    DrcOnlinePaymentService,
  ],
})
export class DirectChannelsModule {}
