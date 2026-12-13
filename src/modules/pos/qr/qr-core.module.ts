import { Module } from '@nestjs/common';

import { DatabaseModule } from '../../../database/database.module';
import { CrmModule } from '../../crm/crm.module';
import { TaxModule } from '../../tax/tax.module';

import { QrBillFiguresService } from './qr-bill-figures.service';
import { QrHooksService } from './qr-hooks.service';
import { QrIdentityService } from './qr-identity.service';
import { QrNotifyService } from './qr-notify.service';
import {
  DisabledWebPushProvider,
  LogNotificationProvider,
} from './qr-providers';
import { QrRateLimiter } from './qr-rate-limiter.service';
import { QrSessionService } from './qr-session.service';
import { QrSettingsService } from './qr-settings.service';
import { QrTrackerService } from './qr-tracker.service';
import { QrVisitsService } from './qr-visits.service';
import { QR_NOTIFICATION_PROVIDER, QR_WEB_PUSH_PROVIDER } from './qr.constants';

/*
 * The part of QR that does NOT depend on PosModule, so PosModule can import
 * it (for QrHooksService) without a circular import. The controllers, the
 * draft -> order conversion and the jobs live in QrModule.
 *
 * To enable Web Push / a real SMS gateway, replace the two useClass lines.
 */
@Module({
  imports: [DatabaseModule, CrmModule, TaxModule],
  providers: [
    QrSettingsService,
    QrRateLimiter,
    QrNotifyService,
    QrIdentityService,
    QrVisitsService,
    QrSessionService,
    QrTrackerService,
    QrBillFiguresService,
    QrHooksService,
    { provide: QR_WEB_PUSH_PROVIDER, useClass: DisabledWebPushProvider },
    { provide: QR_NOTIFICATION_PROVIDER, useClass: LogNotificationProvider },
  ],
  exports: [
    QrHooksService,
    QrSettingsService,
    QrRateLimiter,
    QrNotifyService,
    QrIdentityService,
    QrVisitsService,
    QrSessionService,
    QrTrackerService,
    QrBillFiguresService,
  ],
})
export class QrCoreModule {}
