import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { NotificationsService } from '../../modules/notifications/notifications.service';

type Db = Knex | Knex.Transaction;

interface NotifiedUser {
  id: string;
  username: string;
  full_name: string;
}

/*
 * NTF — security notifications (all locked: the user cannot switch
 * them off). Sent to the user himself, so the actor is never set
 * (the engine never notifies the actor).
 */
@Injectable()
export class SecurityNotifierService {
  constructor(private readonly notifications: NotificationsService) {}

  /*
   * Too many failed attempts: the user and whoever manages users.
   */
  accountLocked(
    db: Db,
    user: NotifiedUser,
    lockedUntil: Date,
    factor: 'password' | 'mfa',
  ): Promise<unknown> {
    return this.notifications.notify(db, {
      type: 'security.account_locked',
      params: {
        username: user.username,
        full_name: user.full_name,
        locked_until: lockedUntil.toISOString(),
        factor,
      },
      entity: { kind: 'user', id: user.id, label: user.full_name },
      recipients: {
        userIds: [user.id],
        permissions: [{ code: 'sec.user.update', branchId: null }],
      },
    });
  }

  /*
   * Sign-in from a device / IP never used before by this user.
   */
  async newLogin(
    db: Db,
    userId: string,
    sessionId: string,
    deviceId: string | null,
    ipAddress: string | null,
  ): Promise<void> {
    const isNew = await this.notifications.isNewLoginOrigin(
      db,
      userId,
      sessionId,
      deviceId,
      ipAddress,
    );

    if (!isNew) return;

    await this.notifications.notify(db, {
      type: 'security.new_login',
      params: {
        ip_address: ipAddress,
        device_id: deviceId,
        at: new Date().toISOString(),
      },
      entity: { kind: 'session', id: sessionId },
      recipients: { userIds: [userId] },
      dedupeKey: `security.new_login:${sessionId}`,
    });
  }

  mfaEnabled(db: Db, userId: string): Promise<unknown> {
    return this.notifications.notify(db, {
      type: 'security.mfa_enabled',
      params: { method: 'email' },
      recipients: { userIds: [userId] },
    });
  }

  /*
   * method: change (by the user) / reset (forgot password link).
   */
  passwordChanged(
    db: Db,
    userId: string,
    method: 'change' | 'reset',
  ): Promise<unknown> {
    return this.notifications.notify(db, {
      type: 'security.password_changed',
      params: { method, at: new Date().toISOString() },
      recipients: { userIds: [userId] },
    });
  }
}
