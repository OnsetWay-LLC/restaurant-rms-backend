import { Module } from '@nestjs/common';

import { DatabaseModule } from '../../database/database.module';
import { MailModule } from '../../mail/mail.module';

import { ApnsPushProvider } from './channels/apns-push.provider';
import { FcmPushProvider } from './channels/fcm-push.provider';
import { NtfChannelsService } from './channels/ntf-channels.service';
import { NtfDeliveryService } from './channels/ntf-delivery.service';
import { NtfDevicesService } from './channels/ntf-devices.service';
import { PushDispatcherService } from './channels/push-dispatcher.service';
import { NotificationsStreamBus } from './notifications-stream.bus';
import { NotificationsRepository } from './notifications.repository';
import { NotificationsService } from './notifications.service';

/*
 * NTF — the producer side only (notify / resolve), with no auth
 * dependency, so AuthModule itself can import it (security events)
 * without a module cycle. NotificationsModule adds the inbox endpoints.
 */
@Module({
  imports: [DatabaseModule, MailModule],
  providers: [
    NotificationsRepository,
    NotificationsService,
    NotificationsStreamBus,
    /* Z2_FIN: e-mail + push (FCM / APNs) channels, disabled until configured */
    FcmPushProvider,
    ApnsPushProvider,
    NtfChannelsService,
    PushDispatcherService,
    NtfDevicesService,
    NtfDeliveryService,
  ],
  exports: [
    NotificationsRepository,
    NotificationsService,
    NotificationsStreamBus,
    NtfChannelsService,
    PushDispatcherService,
    NtfDevicesService,
    NtfDeliveryService,
  ],
})
export class NotificationsCoreModule {}
