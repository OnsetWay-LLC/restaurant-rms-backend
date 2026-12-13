import { Module } from '@nestjs/common';

import { AuthModule } from '../../../auth/auth.module';
import { DatabaseModule } from '../../../database/database.module';
import { CrmModule } from '../../crm/crm.module';
import { EinvoicingModule } from '../../einvoicing/einvoicing.module';
import { MenuModule } from '../../menu/menu.module';
import { PaymentsModule } from '../../payments/payments.module';
import { PosModule } from '../pos.module';
import { RestaurantModule } from '../../organization/restaurant/restaurant.module';

import { KioskAdminController } from './kiosk/kiosk-admin.controller';
import {
  ConnectorCardProvider,
  DisabledCardProvider,
  MockCardProvider,
} from './kiosk/kiosk-card-providers';
import { KioskCardService } from './kiosk/kiosk-card.service';
import { KioskJobsService } from './kiosk/kiosk-jobs.service';
import { KioskPosService } from './kiosk/kiosk-pos.service';
import { KioskRefundService } from './kiosk/kiosk-refund.service';
import { KioskPublicController } from './kiosk/kiosk-public.controller';
import { KioskService } from './kiosk/kiosk.service';
import { QrAdminController } from './qr-admin.controller';
import { QrAdminService } from './qr-admin.service';
import { QrConvertService } from './qr-convert.service';
import { QrCoreModule } from './qr-core.module';
import { QrDraftsService } from './qr-drafts.service';
import { QrJobsService } from './qr-jobs.service';
import { QrMenuService } from './qr-menu.service';
import { QrPublicController } from './qr-public.controller';
import { QrReportsController } from './qr-reports.controller';
import { QrReportsService } from './qr-reports.service';
import { QrRequestsService } from './qr-requests.service';
import { QrServeController } from './qr-serve.controller';
import { QrStreamService } from './qr-stream.service';
import { QrVisitsController } from './qr-visits.controller';

/*
 * POS QR / waiter call / ready notification (decisions section F).
 *
 * Needs PosModule to EXPORT OrdersService and OrderKitchenService (the draft
 * is converted through them). PosModule in turn imports QrCoreModule for
 * QrHooksService - QrCoreModule does not import PosModule, so there is no
 * cycle. Import THIS module in AppModule. See NOTES.md.
 */
@Module({
  imports: [
    DatabaseModule,
    AuthModule,
    RestaurantModule,
    CrmModule,
    MenuModule,
    PosModule,
    QrCoreModule,
    PaymentsModule,
    EinvoicingModule,
  ],
  controllers: [
    QrAdminController,
    QrServeController,
    QrReportsController,
    QrPublicController,
    /* Q1 */
    QrVisitsController,
    KioskPublicController,
    KioskAdminController,
  ],
  providers: [
    QrAdminService,
    QrMenuService,
    QrRequestsService,
    QrConvertService,
    QrDraftsService,
    QrStreamService,
    QrReportsService,
    QrJobsService,
    /* Q1 kiosk */
    DisabledCardProvider,
    MockCardProvider,
    ConnectorCardProvider,
    KioskCardService,
    KioskPosService,
    KioskRefundService,
    KioskService,
    KioskJobsService,
  ],
  exports: [QrRequestsService],
})
export class QrModule {}
