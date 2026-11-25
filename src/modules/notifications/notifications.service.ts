import { Injectable, Logger } from '@nestjs/common';
import type { Knex } from 'knex';

import { NtfChannelsService } from './channels/ntf-channels.service';
import { NtfDeliveryService } from './channels/ntf-delivery.service';
import type { NewDelivery } from './channels/ntf-delivery.service';
import { isLockedType, NOTIFICATION_TYPES } from './notification-types';
import { NotificationsStreamBus } from './notifications-stream.bus';
import type { StreamSignal } from './notifications-stream.bus';
import { NotificationsRepository } from './notifications.repository';
import type { NotifyInput, NotifyResult } from './notifications.types';

type Db = Knex | Knex.Transaction;

/*
 * NTF — the producer side, used by the other modules.
 *
 * notify(): call it inside the transaction of the event, so a failed
 * action never sends a notification and a done action never loses it.
 * Rules (decisions 2026-10-14):
 * - recipients by permission + branch (restaurant-wide grants included),
 *   plus explicit users; never the actor himself;
 * - user preferences: category off / muted type → not delivered, except
 *   the locked types (payslip, security, urgent);
 * - dedupeKey: the same event is stored once;
 * - groupKey: same key for the same user within one hour → one row with
 *   a count.
 * resolve(): when the task is done, the "action" / "urgent" rows of that
 * entity are closed for every recipient (and marked read).
 */
@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(
    private readonly repository: NotificationsRepository,
    private readonly bus: NotificationsStreamBus,
    private readonly channels: NtfChannelsService,
    private readonly deliveries: NtfDeliveryService,
  ) {}

  get knex(): Knex {
    return this.repository.knex;
  }

  async notify(db: Db, input: NotifyInput): Promise<NotifyResult> {
    const def = NOTIFICATION_TYPES[input.type];

    if (!def) {
      throw new Error(`Unknown notification type ${input.type}.`);
    }

    const users = new Set<string>(
      await this.repository.activeUsers(
        db,
        (input.recipients.userIds ?? []).filter(
          (id): id is string => typeof id === 'string',
        ),
      ),
    );

    for (const permission of input.recipients.permissions ?? []) {
      for (const userId of await this.repository.usersWithPermission(
        db,
        permission.code,
        permission.branchId,
      )) {
        users.add(userId);
      }
    }

    if (input.actorUserId) users.delete(input.actorUserId);

    for (const id of input.excludeUserIds ?? []) {
      if (id) users.delete(id);
    }
    const result: NotifyResult = {
      notification_id: null,
      in_app: 0,
      email: { queued: 0, skipped: 0 },
      push: { queued: 0, skipped: 0 },
    };

    if (users.size === 0) return result;

    const locked = isLockedType(input.type);
    const preferences = new Map(
      (await this.repository.preferencesOf(db, [...users])).map((row) => [
        row.user_id,
        row,
      ]),
    );
    /* a muted type reaches nobody on any channel (the locked types cannot be muted) */
    const unmuted = [...users].filter(
      (userId) =>
        locked || !preferences.get(userId)?.muted_types.includes(input.type),
    );
    const inAppWanted = input.deliver?.in_app !== false;
    const receivers = inAppWanted
      ? unmuted.filter((userId) => {
          if (locked) return true;

          const pref = preferences.get(userId);

          if (!pref) return true;

          return pref.categories[def.category]?.in_app !== false;
        })
      : [];
    const readiness = await this.channels.readiness();
    const queue: NewDelivery[] = [];
    const wants = (
      userId: string,
      channel: 'email' | 'push',
    ): { want: boolean; forced: boolean } => {
      const forced = input.deliver?.[channel] === true;
      const chosen =
        preferences.get(userId)?.categories[def.category]?.[channel] === true;

      return { want: forced || chosen, forced };
    };

    if (
      receivers.length === 0 &&
      !unmuted.some(
        (userId) => wants(userId, 'email').want || wants(userId, 'push').want,
      )
    ) {
      return result;
    }

    const notificationId = await this.repository.insertNotification(db, {
      type: input.type,
      category: def.category,
      priority: def.priority,
      params: JSON.stringify(input.params ?? {}),
      entity_kind: input.entity?.kind ?? null,
      entity_id: input.entity?.id ?? null,
      entity_label: input.entity?.label ?? null,
      branch_id: input.branchId ?? null,
      actor_user_id: input.actorUserId ?? null,
      group_key: input.groupKey ?? null,
      dedupe_key: input.dedupeKey ?? null,
    });

    if (!notificationId) return result;

    result.notification_id = notificationId;
    result.in_app = receivers.length;

    for (const userId of unmuted) {
      for (const channel of ['email', 'push'] as const) {
        const choice = wants(userId, channel);

        if (!choice.want) continue;

        if (readiness[channel]) {
          queue.push({
            notification_id: notificationId,
            user_id: userId,
            channel,
            status: 'pending',
          });
          result[channel].queued += 1;
        } else if (choice.forced) {
          queue.push({
            notification_id: notificationId,
            user_id: userId,
            channel,
            status: 'skipped',
            last_error: 'CHANNEL_NOT_CONFIGURED',
          });
          result[channel].skipped += 1;
        }
      }
    }

    await this.deliveries.enqueue(db, queue);

    const fresh: Record<string, unknown>[] = [];
    const signals: StreamSignal[] = [];

    for (const userId of receivers) {
      const group = input.groupKey
        ? await this.repository.findGroupRow(db, userId, input.groupKey)
        : undefined;

      if (group) {
        await this.repository.addToGroup(db, group.id, notificationId);
        signals.push({ userId, kind: 'updated', rowId: group.id });
        continue;
      }

      fresh.push({
        notification_id: notificationId,
        notification_ids: [notificationId],
        user_id: userId,
        group_key: input.groupKey ?? null,
      });
    }

    for (const row of await this.repository.insertRecipients(db, fresh)) {
      signals.push({ userId: row.user_id, kind: 'created', rowId: row.id });
    }

    this.bus.publishAfterCommit(db, signals);

    return result;
  }

  /*
   * For events outside a transaction: a notification problem never
   * breaks the action itself. Returns what was done (null = it failed).
   */
  async notifySafe(input: NotifyInput): Promise<NotifyResult | null> {
    try {
      return await this.repository.knex.transaction((trx) =>
        this.notify(trx, input),
      );
    } catch (error) {
      this.logger.error(
        `Notification ${input.type} failed: ${(error as Error).message}`,
      );

      return null;
    }
  }

  async resolve(
    db: Db,
    entity: { kind: string; id: string },
    types?: string[],
  ): Promise<void> {
    const ids = await this.repository.actionNotificationIds(
      db,
      entity.kind,
      entity.id,
      types,
    );
    const done = new Set(ids);
    const signals: StreamSignal[] = [];

    for (const row of await this.repository.openRowsFor(db, ids)) {
      const remaining = row.notification_ids.filter((id) => !done.has(id));

      signals.push({ userId: row.user_id, kind: 'updated', rowId: row.id });

      if (remaining.length === 0) {
        await this.repository.updateRecipient(db, row.id, {
          resolved_at: db.fn.now(),
          read_at: db.raw('COALESCE(read_at, now())'),
        });
        continue;
      }

      await this.repository.updateRecipient(db, row.id, {
        notification_ids: remaining,
        notification_id: done.has(row.notification_id)
          ? remaining[remaining.length - 1]
          : row.notification_id,
      });
    }

    this.bus.publishAfterCommit(db, signals);
  }

  userOfEmployee(db: Db, employeeId: string): Promise<string | null> {
    return this.repository.userOfEmployee(db, employeeId);
  }

  /*
   * Name of the employee and his user (null when not linked).
   */
  employeeInfo(
    db: Db,
    employeeId: string,
  ): Promise<{ name: string; user_id: string | null } | null> {
    return this.repository.employeeInfo(db, employeeId);
  }

  userName(db: Db, userId: string): Promise<string | null> {
    return this.repository.userName(db, userId);
  }

  branchCurrency(db: Db, branchId: string): Promise<string | null> {
    return this.repository.branchCurrency(db, branchId);
  }

  warehouseName(db: Db, warehouseId: string): Promise<string | null> {
    return this.repository.warehouseName(db, warehouseId);
  }

  unitCode(db: Db, unitId: string): Promise<string | null> {
    return this.repository.unitCode(db, unitId);
  }

  unitName(db: Db, unitId: string): Promise<string | null> {
    return this.repository.unitName(db, unitId);
  }

  /*
   * security.new_login: true when the user signed in before, but never
   * from this device (or this IP when the device is unknown).
   */
  isNewLoginOrigin(
    db: Db,
    userId: string,
    sessionId: string,
    deviceId: string | null,
    ipAddress: string | null,
  ): Promise<boolean> {
    return this.repository.isNewLoginOrigin(
      db,
      userId,
      sessionId,
      deviceId,
      ipAddress,
    );
  }
}
