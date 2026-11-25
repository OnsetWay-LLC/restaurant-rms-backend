import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import { DatabaseService } from '../../../database/database.service';
import { SysAuditService } from '../audit/sys-audit.service';

const APP = 'app';
const REQUEST_TTL_HOURS = 24;
const APPROVAL_TTL_HOURS = 2;

export type RestoreRequestStatus =
  'pending' | 'approved' | 'rejected' | 'executed' | 'cancelled';

export interface RestoreRequestRow {
  id: string;
  backup_id: string;
  backup_file: string | null;
  status: RestoreRequestStatus;
  reason: string;
  requested_by: string;
  requested_at: Date;
  expires_at: Date;
  decided_by: string | null;
  decided_at: Date | null;
  decision_note: string | null;
  executed_at: Date | null;
}

interface BackupLookup {
  id: string;
  file_name: string;
  status: string;
}

/*
 * Second-person approval of a restore (FR-DIO-011). When
 * sys_settings.restore_requires_approval is on, a restore needs an
 * approved request made by one user and approved by ANOTHER user who
 * holds system.restore.approve (the route checks the permission, the
 * database CHECK and this service check that the two users differ).
 */
@Injectable()
export class RestoreApprovalService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly audit: SysAuditService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  async create(
    backupId: string,
    reason: string,
    userId: string,
    ip: string | null,
  ): Promise<RestoreRequestRow> {
    const backup = await this.db()('sys_backups')
      .withSchema(APP)
      .where({ id: backupId })
      .select<BackupLookup[]>('id', 'file_name', 'status')
      .first();

    if (!backup || backup.status !== 'completed') {
      throw new NotFoundException({
        code: 'BACKUP_NOT_FOUND',
        message: 'A completed backup with this id was not found.',
      });
    }

    await this.expireOld();

    const open = await this.db()('sys_restore_requests')
      .withSchema(APP)
      .where({ backup_id: backupId })
      .whereIn('status', ['pending', 'approved'])
      .select<{ id: string }[]>('id')
      .first();

    if (open) {
      throw new ConflictException({
        code: 'RESTORE_REQUEST_EXISTS',
        message: 'This backup already has an open restore request.',
        request_id: open.id,
      });
    }

    const [row] = await this.db()('sys_restore_requests')
      .withSchema(APP)
      .insert({
        backup_id: backupId,
        backup_file: backup.file_name,
        reason,
        requested_by: userId,
        expires_at: new Date(Date.now() + REQUEST_TTL_HOURS * 3600000),
      })
      .returning<RestoreRequestRow[]>('*');

    await this.audit.record({
      actorUserId: userId,
      action: 'backup.restore_requested',
      entityType: 'restore_request',
      entityId: row.id,
      details: { backup_id: backupId, file: backup.file_name, reason },
      ip,
    });

    return row;
  }

  async list(status?: string): Promise<RestoreRequestRow[]> {
    await this.expireOld();

    const q = this.db()('sys_restore_requests').withSchema(APP);

    if (status) {
      void q.where({ status });
    }

    return q
      .select<RestoreRequestRow[]>('*')
      .orderBy('requested_at', 'desc')
      .limit(100);
  }

  async get(id: string): Promise<RestoreRequestRow> {
    const row = await this.db()('sys_restore_requests')
      .withSchema(APP)
      .where({ id })
      .select<RestoreRequestRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'RESTORE_REQUEST_NOT_FOUND',
        message: 'Restore request was not found.',
      });
    }

    return row;
  }

  async decide(
    id: string,
    decision: 'approved' | 'rejected',
    note: string | null,
    userId: string,
    ip: string | null,
  ): Promise<RestoreRequestRow> {
    await this.expireOld();

    const row = await this.get(id);

    if (row.requested_by === userId) {
      throw new ForbiddenException({
        code: 'RESTORE_SELF_APPROVAL',
        message:
          'The person who requested a restore cannot approve or reject it.',
      });
    }

    if (row.status !== 'pending') {
      throw new ConflictException({
        code: 'RESTORE_REQUEST_NOT_PENDING',
        message: `The request is ${row.status}.`,
      });
    }

    const patch: Record<string, unknown> = {
      status: decision,
      decided_by: userId,
      decided_at: new Date(),
      decision_note: note,
    };

    if (decision === 'approved') {
      patch.expires_at = new Date(Date.now() + APPROVAL_TTL_HOURS * 3600000);
    }

    await this.db()('sys_restore_requests')
      .withSchema(APP)
      .where({ id })
      .update(patch);
    await this.audit.record({
      actorUserId: userId,
      action:
        decision === 'approved'
          ? 'backup.restore_approved'
          : 'backup.restore_rejected',
      entityType: 'restore_request',
      entityId: id,
      details: {
        backup_id: row.backup_id,
        requested_by: row.requested_by,
        note,
      },
      ip,
    });

    return this.get(id);
  }

  async cancel(
    id: string,
    userId: string,
    ip: string | null,
  ): Promise<RestoreRequestRow> {
    const row = await this.get(id);

    if (row.requested_by !== userId) {
      throw new ForbiddenException({
        code: 'RESTORE_CANCEL_NOT_OWNER',
        message: 'Only the person who made the request can cancel it.',
      });
    }

    if (row.status !== 'pending' && row.status !== 'approved') {
      throw new ConflictException({
        code: 'RESTORE_REQUEST_NOT_OPEN',
        message: `The request is ${row.status}.`,
      });
    }

    await this.db()('sys_restore_requests')
      .withSchema(APP)
      .where({ id })
      .update({ status: 'cancelled' });
    await this.audit.record({
      actorUserId: userId,
      action: 'backup.restore_request_cancelled',
      entityType: 'restore_request',
      entityId: id,
      ip,
    });

    return this.get(id);
  }

  /* throws unless this request lets the caller restore this backup now */
  async assertUsable(
    requestId: string | undefined,
    backupId: string,
  ): Promise<void> {
    if (!requestId) {
      throw new UnprocessableEntityException({
        code: 'RESTORE_APPROVAL_REQUIRED',
        message:
          'A restore needs the approval of a second person. Create a restore request, have it approved, then send approval_request_id.',
      });
    }

    const row = await this.get(requestId);

    if (
      row.backup_id !== backupId ||
      row.status !== 'approved' ||
      new Date(row.expires_at).getTime() < Date.now()
    ) {
      throw new UnprocessableEntityException({
        code: 'RESTORE_APPROVAL_INVALID',
        message:
          'The restore request is not approved for this backup, was already used, or has expired.',
      });
    }
  }

  async markExecuted(requestId: string): Promise<void> {
    await this.db()('sys_restore_requests')
      .withSchema(APP)
      .where({ id: requestId })
      .update({ status: 'executed', executed_at: new Date() });
  }

  private async expireOld(): Promise<void> {
    await this.db()('sys_restore_requests')
      .withSchema(APP)
      .whereIn('status', ['pending', 'approved'])
      .where('expires_at', '<', new Date())
      .update({ status: 'cancelled', decision_note: 'expired' });
  }
}
