import { Injectable, Logger } from '@nestjs/common';

import { DatabaseService } from '../../../../database/database.service';
import { NOTIFICATION_TYPES } from '../../../notifications/notification-types';
import { NotificationsService } from '../../../notifications/notifications.service';

export interface OrgNotice {
  type: string;
  params?: Record<string, unknown>;
  entity?: { kind: string; id: string; label?: string | null };
  branchId?: string | null;
  actorUserId?: string | null;
  permissionCodes?: string[];
  userIds?: (string | null | undefined)[];
  dedupeKey?: string;
}

/*
 * Sends a notification AFTER the business transaction committed (never
 * inside it) and never fails the caller: a notification problem is logged.
 * An unknown type is skipped with a warning (the type catalog is owned by
 * the notifications module).
 */
@Injectable()
export class OrgNotifyService {
  private readonly logger = new Logger(OrgNotifyService.name);

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly notifications: NotificationsService,
  ) {}

  async send(notice: OrgNotice): Promise<void> {
    if (!(notice.type in NOTIFICATION_TYPES)) {
      this.logger.warn(`Notification type ${notice.type} is not registered.`);

      return;
    }

    try {
      await this.notifications.notify(this.databaseService.getConnection(), {
        type: notice.type,
        params: notice.params,
        entity: notice.entity,
        branchId: notice.branchId ?? null,
        actorUserId: notice.actorUserId ?? null,
        dedupeKey: notice.dedupeKey,
        recipients: {
          userIds: notice.userIds,
          permissions: (notice.permissionCodes ?? []).map((code) => ({
            code,
            branchId: null,
          })),
        },
      });
    } catch (error) {
      this.logger.error(
        `Notification ${notice.type} failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}
