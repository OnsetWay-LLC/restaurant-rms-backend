import { Injectable } from '@nestjs/common';

import { NotificationsService } from '../notifications/notifications.service';

import type { NoticeBody } from './central-parsers';

export const SUBSCRIPTION_MANAGE = 'subscription.manage';

/*
 * POST /tenants/{ref}/notifications: an in-app notice for the users who can
 * manage the subscription (limit-request quotes, renewals, ...).
 */
@Injectable()
export class CentralNoticeService {
  constructor(private readonly notifications: NotificationsService) {}

  async deliver(
    tenantRef: string,
    notice: NoticeBody,
  ): Promise<{ delivered_to: number }> {
    const result = await this.notifications.notifySafe({
      type: 'subscription.notice',
      params: {
        event: notice.event,
        title: notice.title,
        message: notice.message,
        path: notice.path,
        data: notice.data,
      },
      entity: { kind: 'subscription', id: tenantRef, label: notice.title },
      recipients: {
        permissions: [{ code: SUBSCRIPTION_MANAGE, branchId: null }],
      },
      dedupeKey: `${notice.event}:${JSON.stringify(notice.data ?? {})}`.slice(
        0,
        190,
      ),
    });

    return { delivered_to: result?.in_app ?? 0 };
  }
}
