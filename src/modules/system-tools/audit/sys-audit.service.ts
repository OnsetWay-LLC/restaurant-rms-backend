import { Injectable, Logger } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';

const APP = 'app';

export interface SysAuditEvent {
  actorUserId: string | null;
  action: string;
  entityType: string;
  entityId?: string | null;
  details?: unknown;
  ip?: string | null;
}

export interface SysAuditRow {
  id: string;
  occurred_at: Date;
  actor_user_id: string | null;
  action: string;
  entity_type: string;
  entity_id: string | null;
  details: unknown;
  ip: string | null;
}

/*
 * Audit trail of the system tools (exports, imports, backups, restores,
 * settings). Append-only. A failure to write never breaks the operation
 * that is being audited, except inside a caller's own transaction.
 */
@Injectable()
export class SysAuditService {
  private readonly logger = new Logger(SysAuditService.name);

  constructor(private readonly databaseService: DatabaseService) {}

  async record(
    event: SysAuditEvent,
    db?: Knex | Knex.Transaction,
  ): Promise<void> {
    const connection = db ?? this.databaseService.getConnection();

    try {
      await connection('sys_audit_events')
        .withSchema(APP)
        .insert({
          actor_user_id: event.actorUserId,
          action: event.action,
          entity_type: event.entityType,
          entity_id: event.entityId ?? null,
          details:
            event.details === undefined ? null : JSON.stringify(event.details),
          ip: event.ip ?? null,
        });

      /* W5: mirror into the unified audit log (aud_events) */
      await connection('aud_events')
        .withSchema(APP)
        .insert({
          module: 'SYS',
          action: event.action.slice(0, 120),
          entity_type: event.entityType.slice(0, 80),
          entity_id: event.entityId
            ? String(event.entityId).slice(0, 100)
            : null,
          actor_user_id: event.actorUserId,
          severity:
            event.action.endsWith('_denied') || event.action.endsWith('failed')
              ? 'warning'
              : 'info',
          source: 'service',
          details:
            event.details === undefined ? null : JSON.stringify(event.details),
          ip: event.ip ?? null,
        });
    } catch (error) {
      this.logger.error(
        `Audit write failed for ${event.action}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );

      if (db) {
        throw error;
      }
    }
  }

  async list(query: {
    action?: string;
    actor_user_id?: string;
    from?: string;
    to?: string;
    page: number;
    limit: number;
  }): Promise<{
    items: SysAuditRow[];
    total: number;
    page: number;
    limit: number;
  }> {
    const build = (): Knex.QueryBuilder => {
      const q = this.databaseService
        .getConnection()('sys_audit_events')
        .withSchema(APP);

      if (query.action) {
        void q.where(
          'action',
          'like',
          `${query.action.replace(/[\\%_]/g, (c) => `\\${c}`)}%`,
        );
      }

      if (query.actor_user_id) {
        void q.where('actor_user_id', query.actor_user_id);
      }

      if (query.from) {
        void q.where('occurred_at', '>=', query.from);
      }

      if (query.to) {
        void q.where('occurred_at', '<', `${query.to}T23:59:59.999Z`);
      }

      return q;
    };

    const [items, count] = await Promise.all([
      build()
        .select<SysAuditRow[]>('*')
        .orderBy('occurred_at', 'desc')
        .limit(query.limit)
        .offset((query.page - 1) * query.limit),
      build().count<{ count: string }[]>({ count: '*' }).first(),
    ]);

    return {
      items,
      total: Number(count?.count ?? 0),
      page: query.page,
      limit: query.limit,
    };
  }
}
