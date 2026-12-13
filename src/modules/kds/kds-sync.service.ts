import { Injectable, Logger } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';

import { KdsPrintRouterService } from './kds-print-router.service';
import type { BatchPart } from './kds-print-router.service';
import { KdsSettingsService } from './kds-settings.service';
import { APP } from './kds.types';
import type { CourseRow, KdsSettingsRow, TicketRow } from './kds.types';

interface NewLine {
  line_id: string;
  order_id: string;
  station_id: string | null;
  send_batch: number | null;
  name: string;
  quantity: string;
  course: number;
  kitchen_status: string;
  ready_at: Date | null;
}

interface DriftRow {
  item_id: string;
  ticket_id: string;
  order_id: string;
  station_id: string | null;
  item_status: string;
  line_status: string;
  kitchen_status: string;
  line_ready_at: Date | null;
  void_reason_code: string | null;
}

/* only lines sent in the last two days are picked up (no back-fill of old history) */
const LOOKBACK_HOURS = 48;

/*
 * Builds and maintains KDS tickets from the POS lines that were sent to the
 * kitchen (additive: nothing in the POS module changes). It runs from the
 * KDS job every few seconds and lazily before the ticket list is read.
 */
@Injectable()
export class KdsSyncService {
  private readonly logger = new Logger(KdsSyncService.name);

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly settings: KdsSettingsService,
    private readonly router: KdsPrintRouterService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  /* one pass for a branch: new tickets, POS drift, courses, auto-fire, rush */
  async syncBranch(branchId: string): Promise<void> {
    const branch = await this.settings.branchSettings(branchId);

    await this.createTickets(branchId, branch);
    await this.reflectPosChanges(branchId);
    await this.refreshState(branchId);
    await this.autoFire(branchId, branch);
    await this.settings.evaluateRush(branchId);
  }

  /* wiring hook for the POS send path: sync only one order's branch */
  async syncOrder(orderId: string): Promise<void> {
    const order = await this.db()('pos_orders')
      .withSchema(APP)
      .where({ id: orderId })
      .select<{ branch_id: string }[]>('branch_id')
      .first();

    if (order) await this.syncBranch(order.branch_id);
  }

  /* ---------- new tickets ---------- */

  private async createTickets(
    branchId: string,
    branch: KdsSettingsRow,
  ): Promise<void> {
    const lines = await this.db()('pos_order_lines as l')
      .withSchema(APP)
      .join('pos_orders as o', 'o.id', 'l.order_id')
      .leftJoin('kds_ticket_items as i', 'i.line_id', 'l.id')
      .where('o.branch_id', branchId)
      .where('l.status', 'active')
      .whereNull('i.id')
      .whereIn('l.kitchen_status', ['sent', 'ready'])
      .whereNotIn('o.status', ['cancelled', 'voided', 'refunded', 'merged'])
      .whereRaw(`l.sent_at > now() - (? * interval '1 hour')`, [LOOKBACK_HOURS])
      .orderBy([{ column: 'l.sent_at' }, { column: 'l.line_no' }])
      .limit(500)
      .select<NewLine[]>(
        'l.id as line_id',
        'l.order_id',
        'l.station_id',
        'l.send_batch',
        'l.name',
        'l.quantity',
        'l.course',
        'l.kitchen_status',
        'l.ready_at',
      );
    const groups = new Map<string, NewLine[]>();

    for (const line of lines) {
      const key = `${line.order_id}|${line.station_id ?? ''}|${line.send_batch ?? ''}`;
      const list = groups.get(key);

      if (list) list.push(line);
      else groups.set(key, [line]);
    }

    /* the tickets of one (order, send batch), printed together by the routing */
    const batches = new Map<string, { orderId: string; parts: BatchPart[] }>();

    for (const group of groups.values()) {
      try {
        const part = await this.db().transaction(async (trx) =>
          this.createGroup(trx, branchId, branch, group),
        );

        if (part && part.itemIds.length > 0) {
          const key = `${group[0].order_id}|${group[0].send_batch ?? ''}`;
          const batch = batches.get(key) ?? {
            orderId: group[0].order_id,
            parts: [],
          };

          batch.parts.push(part);
          batches.set(key, batch);
        }
      } catch (error) {
        this.logger.error(`KDS ticket sync failed: ${String(error)}`);
      }
    }

    for (const batch of batches.values()) {
      try {
        await this.db().transaction(async (trx) => {
          await this.router.enqueueBatch(
            trx,
            branchId,
            batch.orderId,
            batch.parts,
            null,
          );
        });
      } catch (error) {
        this.logger.error(`KDS print routing failed: ${String(error)}`);
      }
    }
  }

  private async createGroup(
    trx: Knex.Transaction,
    branchId: string,
    branch: KdsSettingsRow,
    group: NewLine[],
  ): Promise<BatchPart | null> {
    const first = group[0];
    const stationSettings = first.station_id
      ? await this.settings.stationSettings(first.station_id, trx)
      : undefined;
    const target = this.settings.thresholds(branch, stationSettings).target;
    let ticket = await trx('kds_tickets')
      .withSchema(APP)
      .where({ order_id: first.order_id })
      .whereRaw(
        `COALESCE(station_id, '00000000-0000-0000-0000-000000000000'::uuid) = COALESCE(?::uuid, '00000000-0000-0000-0000-000000000000'::uuid)`,
        [first.station_id],
      )
      .whereRaw(`COALESCE(send_batch, -1) = ?`, [first.send_batch ?? -1])
      .select<TicketRow[]>('*')
      .first();

    if (!ticket) {
      const [created] = await trx('kds_tickets')
        .withSchema(APP)
        .insert({
          branch_id: branchId,
          order_id: first.order_id,
          station_id: first.station_id,
          send_batch: first.send_batch,
          target_prep_seconds: target,
        })
        .returning<TicketRow[]>('*');

      ticket = created;
    } else if (ticket.closed_at) {
      await trx('kds_tickets')
        .withSchema(APP)
        .where({ id: ticket.id })
        .update({ closed_at: null, updated_at: new Date() });
    }

    const minCourse: { rows: { min: number | null }[] } = await trx.raw(
      `SELECT min(course)::int AS min FROM ${APP}.pos_order_lines
        WHERE order_id = ? AND status = 'active'`,
      [first.order_id],
    );
    const lowest = minCourse.rows[0]?.min ?? 1;
    const now = new Date();
    const firedIds: string[] = [];
    const heldIds: string[] = [];

    for (const line of group) {
      const course = await this.ensureCourse(
        trx,
        branchId,
        line.order_id,
        line.course,
        lowest,
        branch.course_auto_hold,
      );
      const fired = course.status !== 'held';
      const [item] = await trx('kds_ticket_items')
        .withSchema(APP)
        .insert({
          ticket_id: ticket.id,
          line_id: line.line_id,
          course: line.course,
          name: line.name,
          quantity: line.quantity,
          status: line.kitchen_status === 'ready' ? 'ready' : 'queued',
          fire_status: fired ? 'fired' : 'held',
          fired_at: fired ? now : null,
          ready_at:
            line.kitchen_status === 'ready' ? (line.ready_at ?? now) : null,
        })
        .returning<{ id: string }[]>('id');

      (fired ? firedIds : heldIds).push(item.id);
    }

    if (firedIds.length > 0) {
      await trx('kds_tickets')
        .withSchema(APP)
        .where({ id: ticket.id })
        .whereNull('fired_at')
        .update({ fired_at: now, updated_at: now });
    }

    await this.settings.logEvent(trx, {
      branchId,
      orderId: first.order_id,
      ticketId: ticket.id,
      itemId: null,
      stationId: first.station_id,
      type: 'ticket_created',
      to: firedIds.length > 0 ? 'fired' : 'held',
      actor: null,
      payload: { fired: firedIds.length, held: heldIds.length },
    });

    return {
      ticketId: ticket.id,
      stationId: first.station_id,
      itemIds: firedIds,
    };
  }

  private async ensureCourse(
    trx: Knex.Transaction,
    branchId: string,
    orderId: string,
    course: number,
    lowest: number,
    autoHold: boolean,
  ): Promise<CourseRow> {
    const existing = await trx('kds_order_courses')
      .withSchema(APP)
      .where({ order_id: orderId, course })
      .select<CourseRow[]>('*')
      .first();

    if (existing) {
      /* a new item in a finished course reopens it */
      if (existing.status === 'completed' || existing.status === 'voided') {
        const [row] = await trx('kds_order_courses')
          .withSchema(APP)
          .where({ id: existing.id })
          .update({ status: 'fired', completed_at: null })
          .returning<CourseRow[]>('*');

        return row;
      }

      return existing;
    }

    const fireNow = !autoHold || course <= lowest;
    const [row] = await trx('kds_order_courses')
      .withSchema(APP)
      .insert({
        order_id: orderId,
        branch_id: branchId,
        course,
        status: fireNow ? 'fired' : 'held',
        fire_mode: fireNow ? 'initial' : null,
        fired_at: fireNow ? new Date() : null,
      })
      .returning<CourseRow[]>('*');

    return row;
  }

  /* ---------- POS drift: ready / served / voided on the POS side ---------- */

  private async reflectPosChanges(branchId: string): Promise<void> {
    const rows = await this.db()('kds_ticket_items as i')
      .withSchema(APP)
      .join('kds_tickets as t', 't.id', 'i.ticket_id')
      .join('pos_order_lines as l', 'l.id', 'i.line_id')
      .where('t.branch_id', branchId)
      .whereIn('i.status', ['queued', 'cooking', 'ready'])
      .where((q) => {
        void q
          .whereIn('l.status', ['voided', 'removed'])
          .orWhere((w) => {
            void w
              .whereIn('i.status', ['queued', 'cooking'])
              .whereIn('l.kitchen_status', ['ready', 'served']);
          })
          .orWhere((w) => {
            void w
              .where('i.status', 'ready')
              .where('l.kitchen_status', 'served');
          });
      })
      .select<DriftRow[]>(
        'i.id as item_id',
        'i.ticket_id',
        't.order_id',
        't.station_id',
        'i.status as item_status',
        'l.status as line_status',
        'l.kitchen_status',
        'l.ready_at as line_ready_at',
        'l.void_reason_code',
      );

    for (const row of rows) {
      try {
        await this.db().transaction(async (trx) => {
          await this.applyDrift(trx, branchId, row);
        });
      } catch (error) {
        this.logger.error(`KDS drift sync failed: ${String(error)}`);
      }
    }
  }

  private async applyDrift(
    trx: Knex.Transaction,
    branchId: string,
    row: DriftRow,
  ): Promise<void> {
    const now = new Date();
    let patch: Record<string, unknown> | null = null;
    let type = '';
    let to = '';

    if (row.line_status !== 'active') {
      if (row.item_status === 'cooking') {
        /* BR-KDS-05: prep already started -> the chef must confirm the void */
        patch = {
          status: 'void_requested',
          void_origin: 'pos',
          void_requested_at: now,
          void_reason: row.void_reason_code ?? 'voided_in_pos',
        };
        type = 'void_request';
        to = 'void_requested';
      } else if (row.item_status === 'queued') {
        patch = { status: 'voided', voided_at: now, void_origin: 'pos' };
        type = 'void';
        to = 'voided';
      }
    } else if (row.kitchen_status === 'served') {
      patch = {
        status: 'bumped',
        status_before_bump: 'ready',
        bumped_at: now,
        ready_at: row.line_ready_at ?? now,
      };
      type = 'bump';
      to = 'bumped';
    } else if (row.kitchen_status === 'ready') {
      patch = { status: 'ready', ready_at: row.line_ready_at ?? now };
      type = 'ready';
      to = 'ready';
    }

    if (!patch) return;

    const updated = await trx('kds_ticket_items')
      .withSchema(APP)
      .where({ id: row.item_id, status: row.item_status })
      .update({ ...patch, updated_at: now });

    if (updated === 0) return;

    await this.settings.logEvent(trx, {
      branchId,
      orderId: row.order_id,
      ticketId: row.ticket_id,
      itemId: row.item_id,
      stationId: row.station_id,
      type,
      from: row.item_status,
      to,
      actor: null,
      payload: { source: 'pos_sync' },
    });

    /* void_ticket: a removed item that was already printed gets a void sheet */
    if (to === 'voided' || to === 'void_requested') {
      await this.router.enqueueVoid(trx, row.ticket_id, row.item_id);
    }
  }

  /* ---------- courses + closing ---------- */

  async refreshState(branchId: string): Promise<void> {
    await this.refreshCourses(this.db(), branchId);
    await this.closeFinished(this.db(), branchId);
  }

  async refreshCourses(
    conn: Knex | Knex.Transaction,
    branchId: string,
  ): Promise<void> {
    await conn.raw(
      `UPDATE ${APP}.kds_order_courses c
          SET status = 'completed', completed_at = now()
        WHERE c.branch_id = ? AND c.status = 'fired'
          AND EXISTS (SELECT 1 FROM ${APP}.kds_ticket_items i
                        JOIN ${APP}.kds_tickets t ON t.id = i.ticket_id
                       WHERE t.order_id = c.order_id AND i.course = c.course)
          AND NOT EXISTS (SELECT 1 FROM ${APP}.kds_ticket_items i
                            JOIN ${APP}.kds_tickets t ON t.id = i.ticket_id
                           WHERE t.order_id = c.order_id AND i.course = c.course
                             AND i.status IN ('queued','cooking','ready','void_requested'))`,
      [branchId],
    );
    /* a recalled item reopens its course */
    await conn.raw(
      `UPDATE ${APP}.kds_order_courses c
          SET status = 'fired', completed_at = NULL
        WHERE c.branch_id = ? AND c.status = 'completed'
          AND EXISTS (SELECT 1 FROM ${APP}.kds_ticket_items i
                        JOIN ${APP}.kds_tickets t ON t.id = i.ticket_id
                       WHERE t.order_id = c.order_id AND i.course = c.course
                         AND i.status IN ('queued','cooking','ready','void_requested'))`,
      [branchId],
    );
  }

  async closeFinished(
    conn: Knex | Knex.Transaction,
    branchId: string,
  ): Promise<void> {
    await conn.raw(
      `UPDATE ${APP}.kds_tickets k
          SET closed_at = now(), updated_at = now()
        WHERE k.branch_id = ? AND k.closed_at IS NULL
          AND EXISTS (SELECT 1 FROM ${APP}.kds_ticket_items i WHERE i.ticket_id = k.id)
          AND NOT EXISTS (SELECT 1 FROM ${APP}.kds_ticket_items i
                           WHERE i.ticket_id = k.id
                             AND i.status IN ('queued','cooking','ready','void_requested'))`,
      [branchId],
    );
    await conn.raw(
      `UPDATE ${APP}.kds_tickets k
          SET closed_at = NULL, updated_at = now()
        WHERE k.branch_id = ? AND k.closed_at IS NOT NULL
          AND EXISTS (SELECT 1 FROM ${APP}.kds_ticket_items i
                       WHERE i.ticket_id = k.id
                         AND i.status IN ('queued','cooking','ready','void_requested'))`,
      [branchId],
    );
  }

  /* ---------- fire ---------- */

  /* BR-KDS-10: next course fires once the previous one is complete + auto_fire_delay_seconds */
  async autoFire(branchId: string, branch: KdsSettingsRow): Promise<void> {
    const held = await this.db()('kds_order_courses')
      .withSchema(APP)
      .where({ branch_id: branchId, status: 'held' })
      .orderBy('course')
      .select<CourseRow[]>('*');

    for (const course of held) {
      const lower = await this.db()('kds_order_courses')
        .withSchema(APP)
        .where({ order_id: course.order_id })
        .where('course', '<', course.course)
        .whereNot({ status: 'voided' })
        .select<CourseRow[]>('*');
      const allDone = lower.every((c) => c.status === 'completed');

      if (!allDone) continue;

      const lastDone = lower.reduce<number>(
        (max, c) =>
          Math.max(max, c.completed_at ? c.completed_at.getTime() : 0),
        0,
      );

      if (Date.now() < lastDone + branch.auto_fire_delay_seconds * 1000)
        continue;

      try {
        await this.db().transaction(async (trx) => {
          await this.fireCourse(trx, course, 'auto', null);
        });
      } catch (error) {
        this.logger.error(`KDS auto-fire failed: ${String(error)}`);
      }
    }
  }

  /* fires every held item of the course and queues the kitchen print */
  async fireCourse(
    trx: Knex.Transaction,
    course: CourseRow,
    mode: 'auto' | 'manual' | 'early',
    userId: string | null,
  ): Promise<string[]> {
    const now = new Date();

    await trx('kds_order_courses')
      .withSchema(APP)
      .where({ id: course.id })
      .update({
        status: 'fired',
        fire_mode: mode,
        fired_at: now,
        fired_by: userId,
      });

    const items = await trx('kds_ticket_items as i')
      .withSchema(APP)
      .join('kds_tickets as t', 't.id', 'i.ticket_id')
      .where({
        't.order_id': course.order_id,
        'i.course': course.course,
        'i.fire_status': 'held',
      })
      .select<{ id: string; ticket_id: string; station_id: string | null }[]>(
        'i.id',
        'i.ticket_id',
        't.station_id',
      );

    if (items.length > 0) {
      await trx('kds_ticket_items')
        .withSchema(APP)
        .whereIn(
          'id',
          items.map((i) => i.id),
        )
        .update({ fire_status: 'fired', fired_at: now, updated_at: now });
    }

    const ticketIds = [...new Set(items.map((i) => i.ticket_id))];
    const fired: BatchPart[] = [];

    for (const ticketId of ticketIds) {
      const mine = items.filter((i) => i.ticket_id === ticketId);

      await trx('kds_tickets')
        .withSchema(APP)
        .where({ id: ticketId })
        .whereNull('fired_at')
        .update({ fired_at: now, updated_at: now });
      await this.settings.logEvent(trx, {
        branchId: course.branch_id,
        orderId: course.order_id,
        ticketId,
        itemId: null,
        stationId: mine[0]?.station_id ?? null,
        type: mode === 'early' ? 'early_fire' : 'fire',
        to: 'fired',
        actor: userId,
        payload: { course: course.course, mode, items: mine.length },
      });
      fired.push({
        ticketId,
        stationId: mine[0]?.station_id ?? null,
        itemIds: mine.map((i) => i.id),
      });
    }

    if (fired.length > 0) {
      await this.router.enqueueBatch(
        trx,
        course.branch_id,
        course.order_id,
        fired,
        userId,
      );
    }

    return ticketIds;
  }
}
