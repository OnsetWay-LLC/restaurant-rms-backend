import { Injectable, Logger, NotFoundException } from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import { hasPermissionForBranch } from '../../../auth/authorization/permission-check';
import { DatabaseService } from '../../../database/database.service';

import type { NotificationsQueryDto } from './dto/qr-admin.dto';
import { APP, ACTIVE_REQUEST_STATUSES, errorMessage } from './qr.constants';
import type { NotificationRow } from './qr.types';

export interface PushNotificationInput {
  branchId: string;
  kind: string;
  title: string;
  severity?: 'info' | 'warning' | 'red';
  targetRole?: 'waiter' | 'manager' | 'all';
  targetUserId?: string | null;
  tableId?: string | null;
  requestId?: string | null;
  draftId?: string | null;
  orderId?: string | null;
  payload?: unknown;
  channel?: 'internal' | 'sms' | 'whatsapp' | 'push';
  deliveryStatus?: 'sent' | 'failed' | null;
}

/*
 * F4 - the staff notification table behind the floor / waiter stream. Rows
 * are also the audit log of what was sent to customers (channel sms /
 * whatsapp / push) - without the phone number.
 */
@Injectable()
export class QrNotifyService {
  private readonly logger = new Logger(QrNotifyService.name);

  constructor(private readonly databaseService: DatabaseService) {}

  private db() {
    return this.databaseService.getConnection();
  }

  /* a notification failure must never break the request that raised it */
  async push(input: PushNotificationInput): Promise<void> {
    try {
      await this.db()('qr_notifications')
        .withSchema(APP)
        .insert({
          branch_id: input.branchId,
          kind: input.kind,
          severity: input.severity ?? 'info',
          channel: input.channel ?? 'internal',
          delivery_status: input.deliveryStatus ?? null,
          target_role: input.targetRole ?? 'waiter',
          target_user_id: input.targetUserId ?? null,
          table_id: input.tableId ?? null,
          request_id: input.requestId ?? null,
          draft_id: input.draftId ?? null,
          order_id: input.orderId ?? null,
          title: input.title,
          payload: JSON.stringify(input.payload ?? null),
        });
    } catch (error) {
      this.logger.error(`Could not store notification: ${errorMessage(error)}`);
    }
  }

  async list(
    query: NotificationsQueryDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<NotificationRow[]> {
    assertBranchInScope(scope, query.branch_id);

    const userId = user.claims.sub;
    const isManager = hasPermissionForBranch(
      user.authorization.assignments,
      'pos.qr.manage',
      query.branch_id,
    );
    const builder = this.db()('qr_notifications')
      .withSchema(APP)
      .where({ branch_id: query.branch_id });

    /* a manager sees the whole branch; staff see their own and the shared ones */
    if (!isManager) {
      void builder.where((b) => {
        void b.where('target_user_id', userId).orWhere((c) => {
          void c
            .whereNull('target_user_id')
            .whereIn('target_role', ['waiter', 'all']);
        });
      });
    }

    if (query.unread === 'true') void builder.whereNull('read_at');

    return builder
      .orderBy('id', 'desc')
      .limit(query.limit ?? 50)
      .select<NotificationRow[]>('*');
  }

  async markRead(
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<{ id: string; read: boolean }> {
    if (!/^\d{1,18}$/.test(id)) {
      throw new NotFoundException({
        code: 'QR_NOTIFICATION_NOT_FOUND',
        message: 'Notification was not found.',
      });
    }

    const row = await this.db()('qr_notifications')
      .withSchema(APP)
      .where({ id })
      .select<{ branch_id: string }[]>('branch_id')
      .first();

    if (row) {
      assertBranchInScope(scope, row.branch_id);
      await this.db()('qr_notifications')
        .withSchema(APP)
        .where({ id })
        .whereNull('read_at')
        .update({ read_at: new Date(), read_by: user.claims.sub });
    }

    return { id, read: true };
  }

  /* least-loaded waiter of the table's section, else the order's own waiter */
  async assignWaiter(
    sectionId: string,
    responsibleUserId: string | null,
  ): Promise<string | null> {
    const waiters = await this.db()('qr_section_waiters')
      .withSchema(APP)
      .where({ section_id: sectionId })
      .select<{ user_id: string }[]>('user_id');

    if (waiters.length === 0) return responsibleUserId;

    const ids = waiters.map((w) => w.user_id);
    const loads = await this.db()('qr_service_requests')
      .withSchema(APP)
      .whereIn('assigned_user_id', ids)
      .whereIn('status', ACTIVE_REQUEST_STATUSES)
      .select('assigned_user_id')
      .count<{ assigned_user_id: string; count: string }[]>({ count: '*' })
      .groupBy('assigned_user_id');
    const load = new Map(
      loads.map((l) => [l.assigned_user_id, Number(l.count)]),
    );
    let best = ids[0];

    for (const id of ids) {
      if ((load.get(id) ?? 0) < (load.get(best) ?? 0)) best = id;
    }

    return best;
  }
}
