import { Injectable, Logger } from '@nestjs/common';
import type { Knex } from 'knex';

import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';

import type { KitchenArchiveQueryDto } from './dto/gaps.dto';

const APP = 'app';

export const ARCHIVE_AFTER_DAYS = 30;

export type TicketEvent = 'ready' | 'served' | 'voided' | 'auto_archived';

/*
 * B19 — kitchen ticket archive. A snapshot of the ticket line is written
 * when it becomes ready / served / voided, and tickets still sitting in the
 * active store after 30 days are archived (flagged, never deleted).
 */
export async function writeTicketSnapshot(
  trx: Knex.Transaction,
  lineId: string,
  event: TicketEvent,
  actorUserId: string | null,
): Promise<void> {
  await trx.raw(
    `INSERT INTO ${APP}.pos_kitchen_ticket_archive
       (line_id, order_id, branch_id, daily_no, order_type, table_code,
        station_id, send_batch, name, quantity, course, notes, modifiers,
        kitchen_status, line_status, sent_at, ready_at, served_at, event,
        actor_user_id)
     SELECT l.id, o.id, o.branch_id, o.daily_no, o.order_type, t.code,
            l.station_id, l.send_batch, l.name, l.quantity, l.course, l.notes,
            COALESCE((SELECT jsonb_agg(m.name)
                        FROM ${APP}.pos_order_line_modifiers m
                       WHERE m.line_id = l.id), '[]'::jsonb),
            l.kitchen_status, l.status, l.sent_at, l.ready_at, l.served_at,
            ?, ?
       FROM ${APP}.pos_order_lines l
       JOIN ${APP}.pos_orders o ON o.id = l.order_id
       LEFT JOIN ${APP}.tbl_tables t ON t.id = o.table_id
      WHERE l.id = ?`,
    [event, actorUserId, lineId],
  );
}

export interface TicketArchiveRow {
  id: string;
  line_id: string;
  order_id: string;
  branch_id: string;
  daily_no: number;
  order_type: string;
  table_code: string | null;
  station_id: string | null;
  send_batch: number | null;
  name: string;
  quantity: string;
  course: number;
  notes: string | null;
  modifiers: unknown;
  kitchen_status: string;
  line_status: string;
  sent_at: Date | null;
  ready_at: Date | null;
  served_at: Date | null;
  event: string;
  actor_user_id: string | null;
  archived_at: Date;
}

@Injectable()
export class KitchenArchiveService {
  private readonly logger = new Logger(KitchenArchiveService.name);

  constructor(private readonly databaseService: DatabaseService) {}

  private db() {
    return this.databaseService.getConnection();
  }

  async history(query: KitchenArchiveQueryDto, scope: DataScope) {
    assertBranchInScope(scope, query.branch_id);

    const q = this.db()('pos_kitchen_ticket_archive')
      .withSchema(APP)
      .where({ branch_id: query.branch_id })
      .orderBy('archived_at', 'desc')
      .limit(query.limit ?? 100);

    if (query.order_id) void q.where('order_id', query.order_id);
    if (query.from) void q.where('archived_at', '>=', query.from);
    if (query.to) {
      void q.whereRaw('archived_at < (?::date + 1)', [query.to]);
    }

    const items = await q.select<TicketArchiveRow[]>('*');

    return { items };
  }

  /* moves tickets older than 30 days out of the active kitchen store */
  async archiveOld(): Promise<number> {
    return this.db().transaction(async (trx) => {
      const old = await trx('pos_order_lines')
        .withSchema(APP)
        .whereNull('kitchen_archived_at')
        .whereIn('kitchen_status', ['sent', 'ready'])
        .whereRaw(`sent_at < now() - (? || ' days')::interval`, [
          String(ARCHIVE_AFTER_DAYS),
        ])
        .forUpdate()
        .select<{ id: string }[]>('id');

      for (const line of old) {
        await writeTicketSnapshot(trx, line.id, 'auto_archived', null);
      }

      if (old.length > 0) {
        await trx('pos_order_lines')
          .withSchema(APP)
          .whereIn(
            'id',
            old.map((l) => l.id),
          )
          .update({ kitchen_archived_at: new Date() });
        this.logger.log(`Archived ${old.length} old kitchen tickets`);
      }

      return old.length;
    });
  }
}
