import { Injectable } from '@nestjs/common';

import { APP } from './org.util';
import type { Db } from './org.util';

export interface OrgAuditEvent {
  entity: string;
  entityId?: string | null;
  eventType: string;
  branchId?: string | null;
  policyKey?: string | null;
  before?: unknown;
  after?: unknown;
  reason?: string | null;
  actorUserId: string | null;
}

export interface OrgAuditRow {
  id: string;
  entity: string;
  entity_id: string | null;
  event_type: string;
  branch_id: string | null;
  policy_key: string | null;
  before_value: unknown;
  after_value: unknown;
  reason: string | null;
  actor_user_id: string | null;
  created_at: Date;
}

/*
 * ORG audit trail (BR-ORG-07): who changed what, with the value before and
 * after. Append-only; written in the same transaction as the change.
 */
@Injectable()
export class OrgAuditService {
  async record(db: Db, event: OrgAuditEvent): Promise<void> {
    await db('org_audit_events')
      .withSchema(APP)
      .insert({
        entity: event.entity,
        entity_id: event.entityId ?? null,
        event_type: event.eventType,
        branch_id: event.branchId ?? null,
        policy_key: event.policyKey ?? null,
        before_value:
          event.before === undefined ? null : JSON.stringify(event.before),
        after_value:
          event.after === undefined ? null : JSON.stringify(event.after),
        reason: event.reason ?? null,
        actor_user_id: event.actorUserId,
      });
  }
}
