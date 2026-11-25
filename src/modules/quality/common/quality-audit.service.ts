import { Injectable } from '@nestjs/common';

import { APP } from './quality.util';
import type { Db } from './quality.util';

export interface QualityAuditEvent {
  entity: string;
  entityId?: string | null;
  action: string;
  before?: unknown;
  after?: unknown;
  reason?: string | null;
  actorUserId: string | null;
}

/*
 * QLT audit trail: who did what, with the value before and after.
 * Written in the same transaction as the change.
 */
@Injectable()
export class QualityAuditService {
  async record(db: Db, event: QualityAuditEvent): Promise<void> {
    await db('qlt_audit_events')
      .withSchema(APP)
      .insert({
        entity: event.entity,
        entity_id: event.entityId ?? null,
        action: event.action,
        before_value:
          event.before === undefined ? null : JSON.stringify(event.before),
        after_value:
          event.after === undefined ? null : JSON.stringify(event.after),
        reason: event.reason ?? null,
        actor_user_id: event.actorUserId,
      });
  }
}
