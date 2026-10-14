import { Module } from '@nestjs/common';

import { AuthModule } from '../../auth/auth.module';

import { RestaurantModule } from '../organization/restaurant/restaurant.module';

import { NotificationsController } from './notifications.controller';
import { NotificationsCoreModule } from './notifications-core.module';
import { NotificationsInboxService } from './notifications-inbox.service';
import { NotificationsStreamController } from './notifications-stream.controller';
import { NotificationsStreamService } from './notifications-stream.service';

/*
 * NTF — in-app notification center (team lead decision 2026-10-14).
 * Other modules import it (or NotificationsCoreModule) and call
 * NotificationsService.notify() / resolve() inside their transactions.
 */
@Module({
  imports: [NotificationsCoreModule, AuthModule, RestaurantModule],
  controllers: [NotificationsStreamController, NotificationsController],
  providers: [NotificationsInboxService, NotificationsStreamService],
  exports: [NotificationsCoreModule],
})
export class NotificationsModule {}
