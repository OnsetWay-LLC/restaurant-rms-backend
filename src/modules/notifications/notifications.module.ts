import { Module } from '@nestjs/common';

import { AuthModule } from '../../auth/auth.module';
import { DatabaseModule } from '../../database/database.module';

import { RestaurantModule } from '../organization/restaurant/restaurant.module';

import { NotificationsAdminController } from './notifications-admin.controller';
import { NotificationsAnnouncementsService } from './notifications-announcements.service';
import {
  NotificationsChannelsController,
  NotificationsDevicesController,
} from './notifications-channels.controller';
import { NotificationsController } from './notifications.controller';
import { NotificationsCoreModule } from './notifications-core.module';
import { NotificationsInboxService } from './notifications-inbox.service';
import { NotificationsJobsRepository } from './notifications-jobs.repository';
import { NotificationsJobsService } from './notifications-jobs.service';
import { NotificationsStreamController } from './notifications-stream.controller';
import { NotificationsStreamService } from './notifications-stream.service';

/*
 * NTF — in-app notification center (team lead decision 2026-10-14).
 * Other modules import it (or NotificationsCoreModule) and call
 * NotificationsService.notify() / resolve() inside their transactions.
 */
@Module({
  imports: [
    DatabaseModule,
    NotificationsCoreModule,
    AuthModule,
    RestaurantModule,
  ],
  controllers: [
    NotificationsStreamController,
    NotificationsAdminController,
    NotificationsChannelsController,
    NotificationsDevicesController,
    NotificationsController,
  ],
  providers: [
    NotificationsInboxService,
    NotificationsStreamService,
    NotificationsJobsRepository,
    NotificationsJobsService,
    NotificationsAnnouncementsService,
  ],
  exports: [NotificationsCoreModule],
})
export class NotificationsModule {}
