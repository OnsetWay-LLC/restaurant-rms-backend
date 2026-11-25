import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';

const APP = 'app';

export interface CrmAuditEvent {
  customerId: string | null;
  entityType: string;
  entityId?: string | null;
  eventType: string;
  before?: unknown;
  after?: unknown;
  actorUserId: string | null;
}

/*
 * CRM audit trail (FR-CRM-001/002/005/010): who changed what, with the
 * value before and after. Append-only; written in the same transaction as
 * the change it describes.
 */
@Injectable()
export class CrmAuditService {
  constructor(private readonly databaseService: DatabaseService) {}

  async record(
    event: CrmAuditEvent,
    db?: Knex | Knex.Transaction,
  ): Promise<void> {
    const connection = db ?? this.databaseService.getConnection();

    await connection('crm_audit_events')
      .withSchema(APP)
      .insert({
        customer_id: event.customerId,
        entity_type: event.entityType,
        entity_id: event.entityId ?? null,
        event_type: event.eventType,
        before_value:
          event.before === undefined ? null : JSON.stringify(event.before),
        after_value:
          event.after === undefined ? null : JSON.stringify(event.after),
        actor_user_id: event.actorUserId,
      });
  }
}
