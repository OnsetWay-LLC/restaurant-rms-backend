import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';

import { DatabaseService } from '../../../database/database.service';
import { PosGuardsService } from '../../glue/pos-guards.service';
import { ACTIVE_STATUSES } from '../orders/orders.types';

import { QrIdentityService } from './qr-identity.service';
import { QrSettingsService, qrGuestRules } from './qr-settings.service';
import { QrVisitsService } from './qr-visits.service';
import {
  APP,
  ACTIVE_REQUEST_STATUSES,
  SESSION_EXPIRED,
  errorMessage,
  isUnique,
  newToken,
} from './qr.constants';
import type {
  LooseSessionContext,
  OccupyingOrder,
  SessionContext,
  SessionRow,
  TableLite,
} from './qr.types';

const TOUCH_EVERY_MS = 30_000;
/* Q1: a session on a table with no open order closes after this long without a request */
const EMPTY_SESSION_IDLE_MINUTES = 120;

/*
 * F1 / F10 - the table session. A session token belongs to ONE occupancy of a
 * table (one POS order): when the table is freed, paid or the order changes,
 * the session is closed and the next occupancy gets a new token, so a
 * bookmarked old link is rejected with 401 QR_SESSION_EXPIRED.
 *
 * The hooks (onTableOccupied / onTableFreed) make this immediate, but every
 * guest request ALSO re-checks the table's active order, so the module stays
 * correct even if a hook is missed.
 */
@Injectable()
export class QrSessionService {
  private readonly logger = new Logger(QrSessionService.name);

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly settings: QrSettingsService,
    private readonly identity: QrIdentityService,
    private readonly visits: QrVisitsService,
    private readonly posGuards: PosGuardsService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  /* ---------- lookups ---------- */

  private async tableById(id: string): Promise<TableLite | undefined> {
    return this.db()('tbl_tables')
      .withSchema(APP)
      .where({ id })
      .select<TableLite[]>(
        'id',
        'branch_id',
        'section_id',
        'code',
        'status',
        'is_active',
        'merged_into',
      )
      .first();
  }

  /* the order that keeps the table busy (a merged table follows its main table) */
  async activeOrder(table: TableLite): Promise<OccupyingOrder | undefined> {
    return this.db()('pos_orders')
      .withSchema(APP)
      .where({ table_id: table.merged_into ?? table.id })
      .whereIn('status', ACTIVE_STATUSES)
      .select<OccupyingOrder[]>(
        'id',
        'branch_id',
        'daily_no',
        'status',
        'responsible_user_id',
        'customer_id',
      )
      .first();
  }

  /* ---------- open / close ---------- */

  /*
   * Q1: the table's ACTIVE session. `order` may be null (empty table): the
   * session then has no order_id; when the waiter opens the table the same
   * session is attached to the new order (same token, open calls stay).
   */
  private async ensureSession(
    table: TableLite,
    order: OccupyingOrder | null,
  ): Promise<SessionRow> {
    const load = () =>
      this.db()('qr_table_sessions')
        .withSchema(APP)
        .where({ table_id: table.id, status: 'active' })
        .select<SessionRow[]>('*')
        .first();
    const existing = await load();

    if (existing && (existing.order_id ?? null) === (order?.id ?? null)) {
      return existing;
    }

    if (existing && existing.order_id === null && order) {
      await this.db()('qr_table_sessions')
        .withSchema(APP)
        .where({ id: existing.id })
        .update({ order_id: order.id });

      return { ...existing, order_id: order.id };
    }

    if (existing) await this.close(existing.id, 'order_changed');

    try {
      const [row] = await this.db()('qr_table_sessions')
        .withSchema(APP)
        .insert({
          branch_id: table.branch_id,
          table_id: table.id,
          token: newToken(),
          order_id: order?.id ?? null,
        })
        .returning<SessionRow[]>('*');

      return row;
    } catch (error) {
      if (isUnique(error)) {
        const raced = await load();

        if (raced) return raced;
      }

      throw error;
    }
  }

  /* closes a session; its open draft is abandoned and its open calls are cancelled */
  async close(
    sessionId: string,
    reason: string,
    keepRequests = false,
  ): Promise<void> {
    await this.db().transaction(async (trx) => {
      const closed = await trx('qr_table_sessions')
        .withSchema(APP)
        .where({ id: sessionId, status: 'active' })
        .update({
          status: 'closed',
          closed_at: new Date(),
          close_reason: reason,
        })
        .returning<{ id: string }[]>('id');

      if (closed.length === 0) return;

      await trx('qr_order_drafts')
        .withSchema(APP)
        .where({ session_id: sessionId, status: 'open' })
        .update({ status: 'abandoned', updated_at: new Date() });
      await trx('qr_order_drafts')
        .withSchema(APP)
        .where({ session_id: sessionId, status: 'submitted' })
        .update({ status: 'expired', updated_at: new Date() });
      /* Q1: an idle empty-table session leaves its calls open for the waiter */
      if (!keepRequests) {
        await trx('qr_service_requests')
          .withSchema(APP)
          .where({ session_id: sessionId })
          .whereIn('status', ACTIVE_REQUEST_STATUSES)
          .update({ status: 'cancelled', cancel_reason: reason });
      }
    });
  }

  /* ---------- guest entry ---------- */

  /* GET /public/qr/t/:token/session */
  async scan(tableQrToken: string) {
    const row = await this.db()('qr_table_tokens as q')
      .withSchema(APP)
      .join('tbl_tables as t', 't.id', 'q.table_id')
      .where('q.token', tableQrToken)
      .select<(TableLite & { token_active: boolean })[]>(
        't.id',
        't.branch_id',
        't.section_id',
        't.code',
        't.status',
        't.is_active',
        't.merged_into',
        'q.is_active as token_active',
      )
      .first();

    if (!row || !row.token_active || !row.is_active) {
      throw new NotFoundException({
        code: 'QR_TABLE_NOT_FOUND',
        message: 'This QR code is not in use.',
      });
    }

    const settings = await this.settings.get(row.branch_id);

    if (!settings.qr_enabled || settings.hall_screen_only) {
      throw new ForbiddenException({
        code: 'QR_DISABLED',
        message:
          'Ordering from the phone is not available. Please ask the waiter.',
        reason: settings.hall_screen_only ? 'hall_screen_only' : 'disabled',
      });
    }

    const order = (await this.activeOrder(row)) ?? null;
    const session = await this.ensureSession(row, order);
    const identity = await this.identity.get();

    if (Date.now() - session.last_seen_at.getTime() > TOUCH_EVERY_MS) {
      await this.db()('qr_table_sessions')
        .withSchema(APP)
        .where({ id: session.id })
        .update({ last_seen_at: new Date() });
    }

    await this.visits.record(row.branch_id, 'table');

    /*
     * X1_REMAINING: an empty table that a booked reservation is about to take
     * (glue pos_table_hold_mode <> off). Only the time is shown: the guest
     * name of the booking is never sent to a public screen.
     */
    const hold =
      order === null
        ? await this.posGuards.holdOfTable(row.id).catch(() => null)
        : null;

    return {
      session_token: session.token,
      table: { code: row.code },
      branch_id: row.branch_id,
      order_mode: settings.order_mode,
      allow_phone_entry: settings.allow_phone_entry,
      ...qrGuestRules(settings, order !== null),
      restaurant_name: identity.restaurant_name,
      branding: identity.branding,
      reserved_soon: hold !== null,
      reserved_from: hold ? hold.starts_at : null,
    };
  }

  /*
   * Q1: guest endpoints that work on an EMPTY table too (service requests,
   * menu, state): the session must be active; when the table has an order it
   * must be the session's order (a session of an older order is closed).
   */
  async requireLoose(sessionToken: string): Promise<LooseSessionContext> {
    const session = await this.db()('qr_table_sessions')
      .withSchema(APP)
      .where({ token: sessionToken })
      .select<SessionRow[]>('*')
      .first();

    if (!session || session.status !== 'active') {
      throw new UnauthorizedException(SESSION_EXPIRED);
    }

    const table = await this.tableById(session.table_id);

    if (!table || !table.is_active) {
      await this.close(session.id, 'order_gone');
      throw new UnauthorizedException(SESSION_EXPIRED);
    }

    const order = (await this.activeOrder(table)) ?? null;

    if (session.order_id && session.order_id !== (order?.id ?? null)) {
      await this.close(session.id, 'order_gone');
      throw new UnauthorizedException(SESSION_EXPIRED);
    }

    const settings = await this.settings.get(session.branch_id);

    if (!settings.qr_enabled || settings.hall_screen_only) {
      throw new ForbiddenException({
        code: 'QR_DISABLED',
        message:
          'Ordering from the phone is not available. Please ask the waiter.',
        reason: settings.hall_screen_only ? 'hall_screen_only' : 'disabled',
      });
    }

    /* the waiter opened the table: the same session now belongs to the order */
    let current = session;

    if (!session.order_id && order) {
      await this.db()('qr_table_sessions')
        .withSchema(APP)
        .where({ id: session.id })
        .update({ order_id: order.id });
      current = { ...session, order_id: order.id };
    }

    if (Date.now() - session.last_seen_at.getTime() > TOUCH_EVERY_MS) {
      await this.db()('qr_table_sessions')
        .withSchema(APP)
        .where({ id: session.id })
        .update({ last_seen_at: new Date() });
    }

    return { session: current, table, order };
  }

  /* drafts need an open order: 409 QR_TABLE_NOT_OCCUPIED on an empty table */
  assertOrder(ctx: LooseSessionContext): SessionContext {
    if (!ctx.order) {
      throw new ConflictException({
        code: 'QR_TABLE_NOT_OCCUPIED',
        message: 'The table is not open yet. Please ask the waiter to open it.',
      });
    }

    return { session: ctx.session, table: ctx.table, order: ctx.order };
  }

  /*
   * C2 / C3: the guest endpoints that build and send a draft. Menu-and-call
   * branches refuse them (403); an empty table is refused unless the branch
   * lets the guest order any time (409 QR_TABLE_NOT_OCCUPIED).
   */
  async requireForDraft(sessionToken: string): Promise<LooseSessionContext> {
    const ctx = await this.requireLoose(sessionToken);
    const settings = await this.settings.get(ctx.session.branch_id);
    const rules = qrGuestRules(settings, ctx.order !== null);

    if (rules.table_qr_mode === 'menu_and_call') {
      throw new ForbiddenException({
        code: 'QR_ORDERING_DISABLED',
        message:
          'Ordering from the phone is off at this branch. Please ask the waiter.',
      });
    }

    if (!ctx.order && rules.order_start !== 'anytime') {
      throw new ConflictException({
        code: 'QR_TABLE_NOT_OCCUPIED',
        message: 'The table is not open yet. Please ask the waiter to open it.',
      });
    }

    return ctx;
  }

  /* every guest endpoint that needs the order (drafts, DRC service calls) */
  async require(sessionToken: string): Promise<SessionContext> {
    return this.assertOrder(await this.requireLoose(sessionToken));
  }

  /* ---------- hooks (never throw; call them AFTER the POS transaction commits) ---------- */

  async onTableOccupied(tableId: string): Promise<void> {
    try {
      const table = await this.tableById(tableId);
      const order = table ? await this.activeOrder(table) : undefined;

      if (table && order) await this.ensureSession(table, order);
    } catch (error) {
      this.logger.error(`onTableOccupied failed: ${errorMessage(error)}`);
    }
  }

  async onTableFreed(tableId: string, reason = 'table_freed'): Promise<void> {
    try {
      const merged = await this.db()('tbl_tables')
        .withSchema(APP)
        .where({ merged_into: tableId })
        .select<{ id: string }[]>('id');
      const sessions = await this.db()('qr_table_sessions')
        .withSchema(APP)
        .whereIn('table_id', [tableId, ...merged.map((m) => m.id)])
        .where({ status: 'active' })
        .select<{ id: string }[]>('id');

      for (const session of sessions) await this.close(session.id, reason);
    } catch (error) {
      this.logger.error(`onTableFreed failed: ${errorMessage(error)}`);
    }
  }

  /*
   * safety net for the job timer: closes sessions whose order is gone, and
   * (Q1) sessions on an empty table that nobody touched for 2 hours (their
   * open calls stay visible to the waiter).
   */
  async closeStale(): Promise<number> {
    const result = await this.db().raw<{
      rows: { id: string; order_id: string | null }[];
    }>(
      `SELECT s.id, s.order_id
         FROM ${APP}.qr_table_sessions s
         LEFT JOIN ${APP}.tbl_tables t ON t.id = s.table_id
        WHERE s.status = 'active'
          AND (
            (s.order_id IS NOT NULL AND NOT EXISTS (
              SELECT 1 FROM ${APP}.pos_orders o
               WHERE o.table_id = COALESCE(t.merged_into, s.table_id)
                 AND o.status = ANY(?)
                 AND o.id = s.order_id
            ))
            OR
            (s.order_id IS NULL
             AND s.last_seen_at < now() - make_interval(mins => ?::int)
             AND NOT EXISTS (
              SELECT 1 FROM ${APP}.pos_orders o
               WHERE o.table_id = COALESCE(t.merged_into, s.table_id)
                 AND o.status = ANY(?)
            ))
          )`,
      [ACTIVE_STATUSES, EMPTY_SESSION_IDLE_MINUTES, ACTIVE_STATUSES],
    );

    for (const row of result.rows) {
      if (row.order_id) await this.close(row.id, 'order_gone');
      else await this.close(row.id, 'idle', true);
    }

    /* calls kept open after an idle close are dropped after 12 hours */
    await this.db().raw(
      `UPDATE ${APP}.qr_service_requests r
          SET status = 'cancelled', cancel_reason = 'stale'
        WHERE r.status = ANY(?)
          AND r.created_at < now() - interval '12 hours'
          AND EXISTS (
            SELECT 1 FROM ${APP}.qr_table_sessions s
             WHERE s.id = r.session_id AND s.status = 'closed'
          )`,
      [ACTIVE_REQUEST_STATUSES],
    );

    return result.rows.length;
  }
}
