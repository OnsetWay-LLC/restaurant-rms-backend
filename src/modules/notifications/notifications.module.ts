import { Module } from '@nestjs/common';

import { AuthModule } from '../../auth/auth.module';
import { DatabaseModule } from '../../database/database.module';

import { RestaurantModule } from '../organization/restaurant/restaurant.module';

import { NotificationsController } from './notifications.controller';
import { NotificationsInboxService } from './notifications-inbox.service';
import { NotificationsRepository } from './notifications.repository';
import { NotificationsService } from './notifications.service';

/*
 * NTF — in-app notification center (team lead decision 2026-10-14).
 * Other modules import it and call NotificationsService.notify() /
 * resolve() inside their transactions.
 */
@Module({
  imports: [DatabaseModule, AuthModule, RestaurantModule],
  controllers: [NotificationsController],
  providers: [
    NotificationsRepository,
    NotificationsService,
    NotificationsInboxService,
  ],
  exports: [NotificationsService],
})
export class NotificationsModule {}
