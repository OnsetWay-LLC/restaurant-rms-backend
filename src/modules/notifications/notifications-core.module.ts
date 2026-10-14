import { Module } from '@nestjs/common';

import { DatabaseModule } from '../../database/database.module';

import { NotificationsRepository } from './notifications.repository';
import { NotificationsService } from './notifications.service';

/*
 * NTF — the producer side only (notify / resolve), with no auth
 * dependency, so AuthModule itself can import it (security events)
 * without a module cycle. NotificationsModule adds the inbox endpoints.
 */
@Module({
  imports: [DatabaseModule],
  providers: [NotificationsRepository, NotificationsService],
  exports: [NotificationsRepository, NotificationsService],
})
export class NotificationsCoreModule {}
