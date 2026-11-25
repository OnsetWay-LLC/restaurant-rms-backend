import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';
import { APP } from '../sales.constants';

export interface SalAuditEvent {
  customerId: string | null;
  entityType: string;
  entityId?: string | null;
  eventType: string;
  before?: unknown;
  after?: unknown;
  actorUserId: string | null;
}

/*
 * SAL audit trail (the audit_log of the SRS): append-only, written in the
 * same transaction as the change it describes.
 */
@Injectable()
export class SalAuditService {
  constructor(private readonly databaseService: DatabaseService) {}

  async record(
    event: SalAuditEvent,
    db?: Knex | Knex.Transaction,
  ): Promise<void> {
    const connection = db ?? this.databaseService.getConnection();

    await connection('sal_audit_events')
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
