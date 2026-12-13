import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import { assertBranchInScope } from '../../auth/authorization/data-scope';
import type { DataScope } from '../../auth/authorization/data-scope';
import { hasPermissionForBranch } from '../../auth/authorization/permission-check';
import { DatabaseService } from '../../database/database.service';
import { allergiesOfCustomers } from '../crm/preferences/customer-allergies';
import type { CustomerAllergy } from '../crm/preferences/customer-allergies';

import type {
  KdsActionDto,
  KdsEventsQueryDto,
  KdsMoveTicketDto,
  KdsPriorityDto,
  KdsTicketsQueryDto,
  KdsVoidRequestDto,
  Report86Dto,
  ReportWasteDto,
} from './dto/kds.dto';
import { KdsSettingsService } from './kds-settings.service';
import { KdsSyncService } from './kds-sync.service';
import { KdsRecipesService } from './kds-recipes.service';
import { KdsPosBridge } from './pos-bridge';
import { APP, timerLevel } from './kds.types';
import type {
  CourseRow,
  ItemRow,
  ItemStatus,
  KdsSettingsRow,
  StationSettingsRow,
  TicketRow,
} from './kds.types';

export interface TicketItemView {
  id: string;
  line_id: string;
  /* A1: the dish and its approved recipe at this branch (null = no recipe) */
  menu_item_id: string;
  recipe_id: string | null;
  name: string;
  quantity: string;
  course: number;
  status: ItemStatus;
  fire_status: 'held' | 'fired';
  notes: string | null;
  modifiers: string[];
  /* E3: the build-your-order picks (null for a normal line) */
  builder: unknown;
  /* E10: set when the line is a component of a meal */
  combo: { line_id: string; name: string; no: number } | null;
  started_at: Date | null;
  ready_at: Date | null;
  bumped_at: Date | null;
  recall_count: number;
  void_origin: string | null;
  void_reason: string | null;
  recallable_until: string | null;
}

export interface TicketView {
  id: string;
  order_id: string;
  daily_no: number;
  order_type: string;
  source: 'pos' | 'qr' | 'online' | 'kiosk';
  table_code: string | null;
  station_id: string | null;
  station_name: string | null;
  send_batch: number | null;
  priority: number;
  is_rush_ticket: boolean;
  status: string;
  fired_at: Date | null;
  closed_at: Date | null;
  target_prep_seconds: number;
  elapsed_seconds: number;
  percent: number;
  timer_level: 'green' | 'yellow' | 'red';
  station_rush_mode: boolean;
  held_items: number;
  has_allergy_warning: boolean;
  allergy_warnings: CustomerAllergy[];
  items: TicketItemView[];
}

interface TicketJoin extends TicketRow {
  daily_no: number;
  order_type: string;
  source: 'pos' | 'qr' | 'online' | 'kiosk';
  table_code: string | null;
  station_name: string | null;
  customer_id: string | null;
}

interface ItemJoin extends ItemRow {
  combo_line_id: string | null;
  builder: unknown;
  notes: string | null;
  menu_item_id: string;
}

const CLOSED_WINDOW_HOURS = 2;

/* where the order came from: pos | qr | online | kiosk */
const SOURCE_SQL = `(CASE
  WHEN o.order_type = 'kiosk' OR o.source_channel = 'kiosk' THEN 'kiosk'
  WHEN o.source_channel IN ('web','app','online','direct','store')
    OR EXISTS (SELECT 1 FROM ${APP}.drc_orders d WHERE d.pos_order_id = o.id) THEN 'online'
  WHEN o.order_type = 'qr_order' OR o.client_generated_id LIKE 'qr-draft-%' THEN 'qr'
  ELSE 'pos' END) AS source`;
const SYNC_THROTTLE_MS = 1500;

@Injectable()
export class KdsTicketsService {
  private readonly lastSync = new Map<string, number>();

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly settings: KdsSettingsService,
    private readonly sync: KdsSyncService,
    private readonly bridge: KdsPosBridge,
    private readonly recipes: KdsRecipesService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  private assertPermission(
    user: AuthenticatedUserContext,
    code: string,
    branchId: string,
  ): void {
    if (
      !hasPermissionForBranch(user.authorization.assignments, code, branchId)
    ) {
      throw new ForbiddenException({
        code: 'PERMISSION_DENIED',
        message: `You need ${code} in this branch.`,
      });
    }
  }

  /* ---------- reading ---------- */

  private async syncThrottled(branchId: string): Promise<void> {
    const last = this.lastSync.get(branchId) ?? 0;

    if (Date.now() - last < SYNC_THROTTLE_MS) return;

    this.lastSync.set(branchId, Date.now());
    await this.sync.syncBranch(branchId);
  }

  async list(query: KdsTicketsQueryDto, scope: DataScope) {
    assertBranchInScope(scope, query.branch_id);
    await this.syncThrottled(query.branch_id);

    const includeClosed = query.include_closed === 'true';
    const tickets = await this.db()('kds_tickets as k')
      .withSchema(APP)
      .join('pos_orders as o', 'o.id', 'k.order_id')
      .leftJoin('tbl_tables as t', 't.id', 'o.table_id')
      .leftJoin('kds_stations as s', 's.id', 'k.station_id')
      .where('k.branch_id', query.branch_id)
      .whereNotNull('k.fired_at')
      .modify((q) => {
        if (query.station_id) void q.where('k.station_id', query.station_id);

        if (includeClosed) {
          void q.where((w) => {
            void w
              .whereNull('k.closed_at')
              .orWhereRaw(`k.closed_at > now() - (? * interval '1 hour')`, [
                CLOSED_WINDOW_HOURS,
              ]);
          });
        } else {
          void q.whereNull('k.closed_at');
        }
      })
      .orderBy([
        { column: 'k.priority', order: 'desc' },
        { column: 'k.fired_at', order: 'asc' },
      ])
      .limit(300)
      .select<TicketJoin[]>(
        'k.*',
        'o.daily_no',
        'o.order_type',
        this.db().raw(SOURCE_SQL),
        't.code as table_code',
        's.name as station_name',
        'o.customer_id',
      );

    return {
      items: await this.toViews(query.branch_id, tickets, includeClosed),
      server_time: new Date().toISOString(),
    };
  }

  async get(id: string, scope: DataScope): Promise<TicketView> {
    const ticket = await this.db()('kds_tickets as k')
      .withSchema(APP)
      .join('pos_orders as o', 'o.id', 'k.order_id')
      .leftJoin('tbl_tables as t', 't.id', 'o.table_id')
      .leftJoin('kds_stations as s', 's.id', 'k.station_id')
      .where('k.id', id)
      .select<TicketJoin[]>(
        'k.*',
        'o.daily_no',
        'o.order_type',
        this.db().raw(SOURCE_SQL),
        't.code as table_code',
        's.name as station_name',
        'o.customer_id',
      )
      .first();

    if (!ticket) {
      throw new NotFoundException({
        code: 'KDS_TICKET_NOT_FOUND',
        message: 'Ticket was not found.',
      });
    }

    assertBranchInScope(scope, ticket.branch_id);

    const [view] = await this.toViews(ticket.branch_id, [ticket], true);

    return view;
  }

  private async toViews(
    branchId: string,
    tickets: TicketJoin[],
    includeBumped: boolean,
  ): Promise<TicketView[]> {
    if (tickets.length === 0) return [];

    const branch = await this.settings.branchSettings(branchId);
    const stationSettings = await this.db()('kds_station_settings')
      .withSchema(APP)
      .where({ branch_id: branchId })
      .select<StationSettingsRow[]>('*');
    const items = await this.db()('kds_ticket_items as i')
      .withSchema(APP)
      .join('pos_order_lines as l', 'l.id', 'i.line_id')
      .whereIn(
        'i.ticket_id',
        tickets.map((t) => t.id),
      )
      .orderBy([{ column: 'i.course' }, { column: 'l.line_no' }])
      .select<ItemJoin[]>(
        'i.*',
        'l.notes',
        'l.builder',
        'l.combo_line_id',
        'l.item_id as menu_item_id',
      );
    const comboIds = [
      ...new Set(
        items
          .map((i) => i.combo_line_id)
          .filter((id): id is string => id !== null),
      ),
    ];
    const mealRows = comboIds.length
      ? await this.db()('pos_order_lines')
          .withSchema(APP)
          .whereIn('combo_line_id', comboIds)
          .whereNotNull('combo_snapshot')
          .orderBy('line_no', 'asc')
          .select<
            {
              order_id: string;
              combo_line_id: string;
              combo_snapshot: { name?: string };
            }[]
          >('order_id', 'combo_line_id', 'combo_snapshot')
      : [];
    const mealNameOf = new Map(
      mealRows.map((m) => [m.combo_line_id, m.combo_snapshot?.name ?? '']),
    );
    const mealNoOf = new Map<string, number>();
    const perOrder = new Map<string, number>();

    for (const m of mealRows) {
      const next = (perOrder.get(m.order_id) ?? 0) + 1;

      perOrder.set(m.order_id, next);
      mealNoOf.set(m.combo_line_id, next);
    }
    const mods = items.length
      ? await this.db()('pos_order_line_modifiers')
          .withSchema(APP)
          .whereIn(
            'line_id',
            items.map((i) => i.line_id),
          )
          .select<{ line_id: string; name: string }[]>('line_id', 'name')
      : [];
    const recipeIds = await this.recipes.recipeIdsFor(
      branchId,
      items.map((i) => i.menu_item_id),
    );
    const allergies = await allergiesOfCustomers(
      this.db(),
      tickets.flatMap((t) => (t.customer_id ? [t.customer_id] : [])),
    );
    const nowMs = Date.now();

    return tickets.map((t) => {
      const station = stationSettings.find(
        (s) => s.station_id === t.station_id,
      );
      const mine = items.filter((i) => i.ticket_id === t.id);
      const elapsed = t.fired_at
        ? Math.max(0, Math.floor((nowMs - t.fired_at.getTime()) / 1000))
        : 0;
      const { percent, level } = timerLevel(elapsed, {
        target: t.target_prep_seconds,
        warnPct: station?.warn_pct ?? branch.warn_pct,
        criticalPct: station?.critical_pct ?? branch.critical_pct,
      });
      const shown = mine.filter(
        (i) =>
          i.fire_status === 'fired' && (includeBumped || i.status !== 'bumped'),
      );
      const live = mine.filter(
        (i) =>
          i.fire_status === 'fired' &&
          ['queued', 'cooking', 'ready', 'void_requested'].includes(i.status),
      );
      const warnings = t.customer_id
        ? (allergies.get(t.customer_id) ?? [])
        : [];
      const status = this.ticketStatus(t, mine, live);

      return {
        id: t.id,
        order_id: t.order_id,
        daily_no: t.daily_no,
        order_type: t.order_type,
        source: t.source,
        table_code: t.table_code,
        station_id: t.station_id,
        station_name: t.station_name,
        send_batch: t.send_batch,
        priority: t.priority,
        is_rush_ticket: t.priority === 2,
        status,
        fired_at: t.fired_at,
        closed_at: t.closed_at,
        target_prep_seconds: t.target_prep_seconds,
        elapsed_seconds: elapsed,
        percent,
        timer_level: level,
        station_rush_mode:
          station?.rush_active === true || station?.rush_manual === true,
        held_items: mine.filter((i) => i.fire_status === 'held').length,
        has_allergy_warning: warnings.length > 0,
        allergy_warnings: warnings,
        items: shown.map((i) => ({
          id: i.id,
          line_id: i.line_id,
          menu_item_id: i.menu_item_id,
          recipe_id: recipeIds.get(i.menu_item_id) ?? null,
          name: i.name,
          quantity: i.quantity,
          course: i.course,
          status: i.status,
          fire_status: i.fire_status,
          notes: i.notes,
          modifiers: mods
            .filter((m) => m.line_id === i.line_id)
            .map((m) => m.name),
          builder: i.builder ?? null,
          combo: i.combo_line_id
            ? {
                line_id: i.combo_line_id,
                name: mealNameOf.get(i.combo_line_id) ?? '',
                no: mealNoOf.get(i.combo_line_id) ?? 1,
              }
            : null,
          started_at: i.started_at,
          ready_at: i.ready_at,
          bumped_at: i.bumped_at,
          recall_count: i.recall_count,
          void_origin: i.void_origin,
          void_reason: i.void_reason,
          recallable_until:
            i.status === 'bumped' && i.bumped_at
              ? new Date(
                  i.bumped_at.getTime() + branch.recall_window_seconds * 1000,
                ).toISOString()
              : null,
        })),
      };
    });
  }

  private ticketStatus(t: TicketRow, all: ItemRow[], live: ItemRow[]): string {
    if (all.length > 0 && all.every((i) => i.status === 'voided'))
      return 'voided';
    if (t.closed_at) return 'bumped';
    if (live.length === 0) return 'held';
    if (live.some((i) => i.status === 'void_requested'))
      return 'void_requested';
    if (live.every((i) => i.status === 'ready')) return 'ready';
    if (live.some((i) => i.status === 'cooking')) return 'cooking';

    return 'queued';
  }

  async events(query: KdsEventsQueryDto, scope: DataScope) {
    assertBranchInScope(scope, query.branch_id);

    const items = await this.db()('kds_bump_events')
      .withSchema(APP)
      .where({ branch_id: query.branch_id })
      .modify((q) => {
        if (query.ticket_id) void q.where('ticket_id', query.ticket_id);
        if (query.item_id) void q.where('item_id', query.item_id);
      })
      .orderBy('created_at', 'desc')
      .limit(query.limit ?? 100)
      .select<Record<string, unknown>[]>('*');

    return { items };
  }

  /* ---------- item actions ---------- */

  private async lock(
    trx: Knex.Transaction,
    itemId: string,
    scope: DataScope,
  ): Promise<{ item: ItemRow; ticket: TicketRow }> {
    const item = await trx('kds_ticket_items')
      .withSchema(APP)
      .where({ id: itemId })
      .forUpdate()
      .select<ItemRow[]>('*')
      .first();

    if (!item) {
      throw new NotFoundException({
        code: 'KDS_ITEM_NOT_FOUND',
        message: 'Kitchen item was not found.',
      });
    }

    const ticket = await trx('kds_tickets')
      .withSchema(APP)
      .where({ id: item.ticket_id })
      .select<TicketRow[]>('*')
      .first();

    if (!ticket) {
      throw new NotFoundException({
        code: 'KDS_TICKET_NOT_FOUND',
        message: 'Ticket was not found.',
      });
    }

    assertBranchInScope(scope, ticket.branch_id);

    return { item, ticket };
  }

  private async seen(
    trx: Knex.Transaction,
    branchId: string,
    type: string,
    clientId: string | undefined,
  ): Promise<boolean> {
    if (!clientId) return false;

    const row = await trx('kds_bump_events')
      .withSchema(APP)
      .where({
        branch_id: branchId,
        event_type: type,
        client_generated_id: clientId,
      })
      .select<{ id: string }[]>('id')
      .first();

    return Boolean(row);
  }

  private assertFired(item: ItemRow): void {
    if (item.fire_status === 'held') {
      throw new UnprocessableEntityException({
        code: 'KDS_COURSE_HELD',
        message: `Course ${item.course} is on hold; fire it first.`,
      });
    }
  }

  private async afterChange(branchId: string): Promise<void> {
    await this.sync.refreshState(branchId);
    await this.settings.evaluateRush(branchId);
  }

  private async itemResult(itemId: string, extra?: Record<string, unknown>) {
    const item = await this.db()('kds_ticket_items')
      .withSchema(APP)
      .where({ id: itemId })
      .select<ItemRow[]>('*')
      .first();
    const ticket = item
      ? await this.db()('kds_tickets')
          .withSchema(APP)
          .where({ id: item.ticket_id })
          .select<TicketRow[]>('id', 'closed_at', 'priority')
          .first()
      : undefined;

    return {
      item,
      ticket_id: item?.ticket_id ?? null,
      ticket_closed: Boolean(ticket?.closed_at),
      ...extra,
    };
  }

  /* queued -> cooking, records started_at */
  async start(
    itemId: string,
    dto: KdsActionDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const branchId = await this.db().transaction(async (trx) => {
      const { item, ticket } = await this.lock(trx, itemId, scope);

      this.assertPermission(user, 'kds.ticket.start', ticket.branch_id);

      if (
        await this.seen(trx, ticket.branch_id, 'start', dto.client_generated_id)
      ) {
        return ticket.branch_id;
      }

      this.assertFired(item);

      if (item.status === 'cooking') return ticket.branch_id;

      if (item.status !== 'queued') {
        throw new ConflictException({
          code: 'KDS_ITEM_STATE',
          message: `The item cannot start from ${item.status}.`,
        });
      }

      const now = new Date();

      await trx('kds_ticket_items')
        .withSchema(APP)
        .where({ id: itemId })
        .update({
          status: 'cooking',
          started_at: now,
          started_by: user.claims.sub,
          updated_at: now,
        });
      await this.settings.logEvent(trx, {
        branchId: ticket.branch_id,
        orderId: ticket.order_id,
        ticketId: ticket.id,
        itemId,
        stationId: ticket.station_id,
        type: 'start',
        from: 'queued',
        to: 'cooking',
        actor: user.claims.sub,
        clientId: dto.client_generated_id,
      });

      return ticket.branch_id;
    });

    await this.afterChange(branchId);

    return this.itemResult(itemId);
  }

  /* cooking/queued -> ready; the POS line becomes ready too (waiter + order status) */
  async ready(
    itemId: string,
    dto: KdsActionDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const outcome = await this.db().transaction(async (trx) => {
      const { item, ticket } = await this.lock(trx, itemId, scope);

      this.assertPermission(user, 'kds.ticket.bump', ticket.branch_id);

      if (
        await this.seen(trx, ticket.branch_id, 'ready', dto.client_generated_id)
      ) {
        return { branchId: ticket.branch_id, lineId: null };
      }

      this.assertFired(item);

      if (item.status === 'ready')
        return { branchId: ticket.branch_id, lineId: item.line_id };

      if (item.status !== 'queued' && item.status !== 'cooking') {
        throw new ConflictException({
          code: 'KDS_ITEM_STATE',
          message: `The item cannot be marked ready from ${item.status}.`,
        });
      }

      const now = new Date();

      await trx('kds_ticket_items')
        .withSchema(APP)
        .where({ id: itemId })
        .update({ status: 'ready', ready_at: now, updated_at: now });
      await this.settings.logEvent(trx, {
        branchId: ticket.branch_id,
        orderId: ticket.order_id,
        ticketId: ticket.id,
        itemId,
        stationId: ticket.station_id,
        type: 'ready',
        from: item.status,
        to: 'ready',
        actor: user.claims.sub,
        clientId: dto.client_generated_id,
      });

      return { branchId: ticket.branch_id, lineId: item.line_id };
    });
    const posSynced = outcome.lineId
      ? await this.bridge.markLineReady(outcome.lineId, user, scope)
      : null;

    await this.afterChange(outcome.branchId);

    return this.itemResult(itemId, { pos_synced: posSynced });
  }

  /* any live state -> bumped (removed from the active screen) */
  async bump(
    itemId: string,
    dto: KdsActionDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const outcome = await this.db().transaction(async (trx) => {
      const { item, ticket } = await this.lock(trx, itemId, scope);

      this.assertPermission(user, 'kds.ticket.bump', ticket.branch_id);

      if (
        await this.seen(trx, ticket.branch_id, 'bump', dto.client_generated_id)
      ) {
        return { branchId: ticket.branch_id, lineId: null };
      }

      /* a repeated bump is accepted silently: no second effect */
      if (item.status === 'bumped')
        return { branchId: ticket.branch_id, lineId: null };

      this.assertFired(item);

      if (item.status === 'void_requested') {
        throw new ConflictException({
          code: 'KDS_ITEM_VOID_REQUESTED',
          message:
            'A void is waiting for confirmation; confirm or reject it first.',
        });
      }

      if (item.status === 'voided') {
        throw new ConflictException({
          code: 'KDS_ITEM_STATE',
          message: 'The item was voided.',
        });
      }

      const now = new Date();

      await trx('kds_ticket_items')
        .withSchema(APP)
        .where({ id: itemId })
        .update({
          status: 'bumped',
          status_before_bump: item.status,
          bumped_at: now,
          bumped_by: user.claims.sub,
          ready_at: item.ready_at ?? now,
          updated_at: now,
        });
      await this.settings.logEvent(trx, {
        branchId: ticket.branch_id,
        orderId: ticket.order_id,
        ticketId: ticket.id,
        itemId,
        stationId: ticket.station_id,
        type: 'bump',
        from: item.status,
        to: 'bumped',
        actor: user.claims.sub,
        clientId: dto.client_generated_id,
      });

      return {
        branchId: ticket.branch_id,
        lineId: item.status === 'ready' ? null : item.line_id,
      };
    });
    const posSynced = outcome.lineId
      ? await this.bridge.markLineReady(outcome.lineId, user, scope)
      : null;

    await this.afterChange(outcome.branchId);

    return this.itemResult(itemId, { pos_synced: posSynced });
  }

  /*
   * BR-KDS-11: anyone who can bump may recall inside the window (60 s);
   * after it only kds.ticket.recall (head chef). The original started_at /
   * ready_at are kept.
   */
  async recall(
    itemId: string,
    dto: KdsActionDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const branchId = await this.db().transaction(async (trx) => {
      const { item, ticket } = await this.lock(trx, itemId, scope);

      this.assertPermission(user, 'kds.ticket.bump', ticket.branch_id);

      if (
        await this.seen(
          trx,
          ticket.branch_id,
          'recall',
          dto.client_generated_id,
        )
      ) {
        return ticket.branch_id;
      }

      if (item.status !== 'bumped' || !item.bumped_at) {
        throw new ConflictException({
          code: 'KDS_ITEM_NOT_BUMPED',
          message: 'Only a bumped item can be recalled.',
        });
      }

      const branch: KdsSettingsRow = await this.settings.branchSettings(
        ticket.branch_id,
        trx,
      );
      const ageSeconds = (Date.now() - item.bumped_at.getTime()) / 1000;
      const late = ageSeconds > branch.recall_window_seconds;

      if (
        late &&
        !hasPermissionForBranch(
          user.authorization.assignments,
          'kds.ticket.recall',
          ticket.branch_id,
        )
      ) {
        throw new ConflictException({
          code: 'RECALL_WINDOW_EXPIRED',
          message: `The ${branch.recall_window_seconds}-second recall window has passed; ask the head chef (kds.ticket.recall).`,
        });
      }

      const before = item.status_before_bump;
      const restore: ItemStatus =
        before === 'queued' || before === 'cooking' || before === 'ready'
          ? before
          : item.started_at
            ? 'cooking'
            : 'queued';
      const now = new Date();

      await trx('kds_ticket_items')
        .withSchema(APP)
        .where({ id: itemId })
        .update({
          status: restore,
          bumped_at: null,
          bumped_by: null,
          recall_count: item.recall_count + 1,
          updated_at: now,
        });
      await this.settings.logEvent(trx, {
        branchId: ticket.branch_id,
        orderId: ticket.order_id,
        ticketId: ticket.id,
        itemId,
        stationId: ticket.station_id,
        type: late ? 'recall_override' : 'recall',
        from: 'bumped',
        to: restore,
        actor: user.claims.sub,
        clientId: dto.client_generated_id,
        payload: { age_seconds: Math.round(ageSeconds), late },
      });

      return ticket.branch_id;
    });

    await this.afterChange(branchId);

    return this.itemResult(itemId);
  }

  /* ---------- void during prep (BR-KDS-05) ---------- */

  async requestVoid(
    itemId: string,
    dto: KdsVoidRequestDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const branchId = await this.db().transaction(async (trx) => {
      const { item, ticket } = await this.lock(trx, itemId, scope);

      this.assertPermission(user, 'kds.ticket.start', ticket.branch_id);

      if (
        await this.seen(
          trx,
          ticket.branch_id,
          'void_request',
          dto.client_generated_id,
        )
      ) {
        return ticket.branch_id;
      }

      if (item.status === 'void_requested') return ticket.branch_id;

      if (item.status === 'ready' || item.status === 'bumped') {
        throw new ConflictException({
          code: 'ITEM_ALREADY_COMPLETED',
          message:
            'The item is already ready; recall it first if it is still inside the recall window.',
        });
      }

      if (item.status !== 'cooking') {
        throw new UnprocessableEntityException({
          code: 'KDS_NOT_STARTED',
          message:
            'Preparation has not started; void the line from the POS instead.',
        });
      }

      const now = new Date();

      await trx('kds_ticket_items')
        .withSchema(APP)
        .where({ id: itemId })
        .update({
          status: 'void_requested',
          void_origin: 'kitchen',
          void_requested_at: now,
          void_requested_by: user.claims.sub,
          void_reason: dto.reason,
          updated_at: now,
        });
      await this.settings.logEvent(trx, {
        branchId: ticket.branch_id,
        orderId: ticket.order_id,
        ticketId: ticket.id,
        itemId,
        stationId: ticket.station_id,
        type: 'void_request',
        from: 'cooking',
        to: 'void_requested',
        actor: user.claims.sub,
        clientId: dto.client_generated_id,
        payload: { reason: dto.reason },
      });

      return ticket.branch_id;
    });

    await this.afterChange(branchId);

    return this.itemResult(itemId);
  }

  async confirmVoid(
    itemId: string,
    dto: KdsActionDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const branchId = await this.db().transaction(async (trx) => {
      const { item, ticket } = await this.lock(trx, itemId, scope);

      this.assertPermission(user, 'kds.ticket.void-confirm', ticket.branch_id);

      if (
        await this.seen(
          trx,
          ticket.branch_id,
          'void_confirm',
          dto.client_generated_id,
        )
      ) {
        return ticket.branch_id;
      }

      if (item.status === 'voided') return ticket.branch_id;

      if (item.status !== 'void_requested') {
        throw new ConflictException({
          code: 'KDS_ITEM_STATE',
          message: 'There is no void waiting for confirmation on this item.',
        });
      }

      const now = new Date();

      await trx('kds_ticket_items')
        .withSchema(APP)
        .where({ id: itemId })
        .update({
          status: 'voided',
          voided_at: now,
          void_confirmed_by: user.claims.sub,
          updated_at: now,
        });
      await this.settings.logEvent(trx, {
        branchId: ticket.branch_id,
        orderId: ticket.order_id,
        ticketId: ticket.id,
        itemId,
        stationId: ticket.station_id,
        type: 'void_confirm',
        from: 'void_requested',
        to: 'voided',
        actor: user.claims.sub,
        clientId: dto.client_generated_id,
        payload: {
          requested_by: item.void_requested_by,
          reason: item.void_reason,
          origin: item.void_origin,
        },
      });

      return ticket.branch_id;
    });

    await this.afterChange(branchId);

    const result = await this.itemResult(itemId);

    return {
      ...result,
      pos_action_required: result.item?.void_origin === 'kitchen',
    };
  }

  async rejectVoid(
    itemId: string,
    dto: KdsActionDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const branchId = await this.db().transaction(async (trx) => {
      const { item, ticket } = await this.lock(trx, itemId, scope);

      this.assertPermission(user, 'kds.ticket.void-confirm', ticket.branch_id);

      if (
        await this.seen(
          trx,
          ticket.branch_id,
          'void_reject',
          dto.client_generated_id,
        )
      ) {
        return ticket.branch_id;
      }

      if (item.status !== 'void_requested') {
        throw new ConflictException({
          code: 'KDS_ITEM_STATE',
          message: 'There is no void waiting for confirmation on this item.',
        });
      }

      if (item.void_origin === 'pos') {
        throw new ConflictException({
          code: 'KDS_VOID_ALREADY_APPLIED',
          message:
            'The POS already voided this line; it can only be confirmed here.',
        });
      }

      await trx('kds_ticket_items')
        .withSchema(APP)
        .where({ id: itemId })
        .update({
          status: 'cooking',
          void_origin: null,
          void_requested_at: null,
          void_requested_by: null,
          void_reason: null,
          updated_at: new Date(),
        });
      await this.settings.logEvent(trx, {
        branchId: ticket.branch_id,
        orderId: ticket.order_id,
        ticketId: ticket.id,
        itemId,
        stationId: ticket.station_id,
        type: 'void_reject',
        from: 'void_requested',
        to: 'cooking',
        actor: user.claims.sub,
        clientId: dto.client_generated_id,
      });

      return ticket.branch_id;
    });

    await this.afterChange(branchId);

    return this.itemResult(itemId);
  }

  /* ---------- priority + station move ---------- */

  async setPriority(
    ticketId: string,
    dto: KdsPriorityDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const ticket = await this.ticketOrFail(ticketId, scope);

    this.assertPermission(user, 'kds.ticket.prioritize', ticket.branch_id);

    await this.db().transaction(async (trx) => {
      await trx('kds_tickets')
        .withSchema(APP)
        .where({ id: ticketId })
        .update({ priority: dto.priority, updated_at: new Date() });
      await this.settings.logEvent(trx, {
        branchId: ticket.branch_id,
        orderId: ticket.order_id,
        ticketId,
        itemId: null,
        stationId: ticket.station_id,
        type: 'priority',
        from: String(ticket.priority),
        to: String(dto.priority),
        actor: user.claims.sub,
      });
    });

    return this.get(ticketId, scope);
  }

  private async ticketOrFail(id: string, scope: DataScope): Promise<TicketRow> {
    const ticket = await this.db()('kds_tickets')
      .withSchema(APP)
      .where({ id })
      .select<TicketRow[]>('*')
      .first();

    if (!ticket) {
      throw new NotFoundException({
        code: 'KDS_TICKET_NOT_FOUND',
        message: 'Ticket was not found.',
      });
    }

    assertBranchInScope(scope, ticket.branch_id);

    return ticket;
  }

  /* FR-KDS-006: load balancing is a human decision - the head chef moves a ticket to a quieter station */
  async moveTicket(
    ticketId: string,
    dto: KdsMoveTicketDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const ticket = await this.ticketOrFail(ticketId, scope);

    this.assertPermission(user, 'kds.ticket.prioritize', ticket.branch_id);

    const target = await this.db()('kds_stations')
      .withSchema(APP)
      .where({
        id: dto.station_id,
        branch_id: ticket.branch_id,
        is_active: true,
      })
      .select<{ id: string }[]>('id')
      .first();

    if (!target) {
      throw new UnprocessableEntityException({
        code: 'KDS_STATION_INVALID',
        message: 'The target is not an active station of this branch.',
      });
    }

    if (ticket.station_id === dto.station_id) return this.get(ticketId, scope);

    const clash = await this.db()('kds_tickets')
      .withSchema(APP)
      .where({ order_id: ticket.order_id, station_id: dto.station_id })
      .whereRaw('COALESCE(send_batch, -1) = ?', [ticket.send_batch ?? -1])
      .select<{ id: string }[]>('id')
      .first();

    if (clash) {
      throw new ConflictException({
        code: 'KDS_TICKET_MERGE_CONFLICT',
        message:
          'The target station already has a ticket for this order batch.',
      });
    }

    const branch = await this.settings.branchSettings(ticket.branch_id);
    const targetSettings = await this.settings.stationSettings(dto.station_id);

    await this.db().transaction(async (trx) => {
      await trx('kds_tickets')
        .withSchema(APP)
        .where({ id: ticketId })
        .update({
          station_id: dto.station_id,
          target_prep_seconds: this.settings.thresholds(branch, targetSettings)
            .target,
          updated_at: new Date(),
        });
      /* keep the legacy POS kitchen screen (pos/kitchen/tickets) on the same station */
      await trx('pos_order_lines')
        .withSchema(APP)
        .whereIn(
          'id',
          trx('kds_ticket_items')
            .withSchema(APP)
            .where({ ticket_id: ticketId })
            .select('line_id'),
        )
        .update({ station_id: dto.station_id });
      await this.settings.logEvent(trx, {
        branchId: ticket.branch_id,
        orderId: ticket.order_id,
        ticketId,
        itemId: null,
        stationId: dto.station_id,
        type: 'move',
        from: ticket.station_id,
        to: dto.station_id,
        actor: user.claims.sub,
      });
    });
    await this.settings.evaluateRush(ticket.branch_id);

    return this.get(ticketId, scope);
  }

  /* ---------- courses (FR-KDS-003) ---------- */

  async courses(orderId: string, scope: DataScope) {
    const order = await this.orderBranch(orderId, scope);
    const rows = await this.db()('kds_order_courses')
      .withSchema(APP)
      .where({ order_id: orderId })
      .orderBy('course')
      .select<CourseRow[]>('*');
    const counts = await this.db()('kds_ticket_items as i')
      .withSchema(APP)
      .join('kds_tickets as t', 't.id', 'i.ticket_id')
      .where('t.order_id', orderId)
      .groupBy('i.course', 'i.status')
      .select<{ course: number; status: string; n: string }[]>(
        'i.course',
        'i.status',
        this.db().raw('count(*)::text as n'),
      );

    return {
      order_id: orderId,
      branch_id: order.branch_id,
      items: rows.map((c) => ({
        ...c,
        items_by_status: Object.fromEntries(
          counts
            .filter((x) => x.course === c.course)
            .map((x) => [x.status, Number(x.n)]),
        ),
      })),
    };
  }

  private async orderBranch(orderId: string, scope: DataScope) {
    const order = await this.db()('pos_orders')
      .withSchema(APP)
      .where({ id: orderId })
      .select<{ id: string; branch_id: string }[]>('id', 'branch_id')
      .first();

    if (!order) {
      throw new NotFoundException({
        code: 'POS_ORDER_NOT_FOUND',
        message: 'Order was not found.',
      });
    }

    assertBranchInScope(scope, order.branch_id);

    return order;
  }

  private async courseOrFail(
    orderId: string,
    course: number,
  ): Promise<CourseRow> {
    const row = await this.db()('kds_order_courses')
      .withSchema(APP)
      .where({ order_id: orderId, course })
      .select<CourseRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'KDS_COURSE_NOT_FOUND',
        message: 'This order has no such course on the kitchen yet.',
      });
    }

    return row;
  }

  /* manual fire; firing before the previous course is complete is an "early fire" (logged) */
  async fireCourse(
    orderId: string,
    courseNo: number,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const order = await this.orderBranch(orderId, scope);

    this.assertPermission(user, 'kds.course.fire', order.branch_id);
    await this.sync.syncBranch(order.branch_id);

    const course = await this.courseOrFail(orderId, courseNo);

    if (course.status === 'completed') {
      throw new ConflictException({
        code: 'COURSE_ALREADY_COMPLETED',
        message: 'This course is already completed.',
      });
    }

    if (course.status === 'fired') {
      return { course, already_fired: true, tickets: [] as string[] };
    }

    const lower = await this.db()('kds_order_courses')
      .withSchema(APP)
      .where({ order_id: orderId })
      .where('course', '<', courseNo)
      .whereNot({ status: 'voided' })
      .select<CourseRow[]>('status');
    const early = lower.some((c) => c.status !== 'completed');
    const tickets = await this.db().transaction((trx) =>
      this.sync.fireCourse(
        trx,
        course,
        early ? 'early' : 'manual',
        user.claims.sub,
      ),
    );

    await this.settings.evaluateRush(order.branch_id);

    return {
      course: await this.courseOrFail(orderId, courseNo),
      already_fired: false,
      early_fire: early,
      tickets,
    };
  }

  async holdCourse(
    orderId: string,
    courseNo: number,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const order = await this.orderBranch(orderId, scope);

    this.assertPermission(user, 'kds.course.fire', order.branch_id);

    const course = await this.courseOrFail(orderId, courseNo);

    if (course.status === 'held') return { course, already_held: true };

    const started = await this.db()('kds_ticket_items as i')
      .withSchema(APP)
      .join('kds_tickets as t', 't.id', 'i.ticket_id')
      .where({ 't.order_id': orderId, 'i.course': courseNo })
      .whereNot('i.status', 'queued')
      .select<{ id: string }[]>('i.id')
      .first();

    if (course.status !== 'fired' || started) {
      throw new ConflictException({
        code: 'KDS_COURSE_STARTED',
        message:
          'Only a fired course whose items are all still queued can be put on hold.',
      });
    }

    await this.db().transaction(async (trx) => {
      await trx('kds_order_courses')
        .withSchema(APP)
        .where({ id: course.id })
        .update({
          status: 'held',
          fire_mode: null,
          fired_at: null,
          fired_by: null,
        });
      await trx('kds_ticket_items')
        .withSchema(APP)
        .whereIn(
          'ticket_id',
          trx('kds_tickets')
            .withSchema(APP)
            .where({ order_id: orderId })
            .select('id'),
        )
        .where({ course: courseNo })
        .update({
          fire_status: 'held',
          fired_at: null,
          updated_at: new Date(),
        });
      await this.settings.logEvent(trx, {
        branchId: order.branch_id,
        orderId,
        ticketId: null,
        itemId: null,
        stationId: null,
        type: 'hold',
        from: 'fired',
        to: 'held',
        actor: user.claims.sub,
        payload: { course: courseNo },
      });
    });

    return {
      course: await this.courseOrFail(orderId, courseNo),
      already_held: false,
    };
  }

  /* ---------- kitchen quick actions (FR-KDS-009) ---------- */

  /* puts the menu item on the 86 list of the branch (mnu_item_suspensions); a repeat does nothing */
  async report86(
    itemId: string,
    dto: Report86Dto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const result = await this.db().transaction(async (trx) => {
      const { ticket } = await this.lock(trx, itemId, scope);

      this.assertPermission(user, 'kds.item.report-86', ticket.branch_id);

      const line = await trx('kds_ticket_items as i')
        .withSchema(APP)
        .join('pos_order_lines as l', 'l.id', 'i.line_id')
        .where('i.id', itemId)
        .select<{ menu_item_id: string }[]>('l.item_id as menu_item_id')
        .first();

      if (!line) {
        throw new NotFoundException({
          code: 'KDS_ITEM_NOT_FOUND',
          message: 'Kitchen item was not found.',
        });
      }

      const inserted: { rows: { id: string }[] } = await trx.raw(
        `INSERT INTO ${APP}.mnu_item_suspensions (item_id, branch_id, reason, started_by)
         VALUES (?, ?, ?, ?)
         ON CONFLICT DO NOTHING
         RETURNING id`,
        [
          line.menu_item_id,
          ticket.branch_id,
          `KDS:${dto.reason_code}${dto.note ? ` ${dto.note}` : ''}`.slice(
            0,
            200,
          ),
          user.claims.sub,
        ],
      );
      const created = inserted.rows.length > 0;

      if (created) {
        await trx('kds_item_actions')
          .withSchema(APP)
          .insert({
            branch_id: ticket.branch_id,
            ticket_id: ticket.id,
            item_id: itemId,
            menu_item_id: line.menu_item_id,
            action: 'report_86',
            reason_code: dto.reason_code,
            note: dto.note ?? null,
            downstream_status: 'applied',
            actor_user_id: user.claims.sub,
          });
        await this.settings.logEvent(trx, {
          branchId: ticket.branch_id,
          orderId: ticket.order_id,
          ticketId: ticket.id,
          itemId,
          stationId: ticket.station_id,
          type: 'report_86',
          actor: user.claims.sub,
          payload: { reason_code: dto.reason_code },
        });
      }

      return { menu_item_id: line.menu_item_id, already_reported: !created };
    });

    return result;
  }

  /*
   * Waste is recorded as a KDS action with downstream_status=pending_qlt: the
   * inventory waste movement is created by the quality (QLT) waste log once it
   * exists. The item stays on the ticket so a remake is not lost.
   */
  async reportWaste(
    itemId: string,
    dto: ReportWasteDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    return this.db().transaction(async (trx) => {
      const { item, ticket } = await this.lock(trx, itemId, scope);

      this.assertPermission(user, 'kds.item.report-waste', ticket.branch_id);

      if (dto.qty !== undefined && !(Number(dto.qty) > 0)) {
        throw new UnprocessableEntityException({
          code: 'KDS_QTY_INVALID',
          message: 'qty must be greater than zero.',
        });
      }

      const afterPrep = item.status === 'ready' || item.status === 'bumped';
      const [row] = await trx('kds_item_actions')
        .withSchema(APP)
        .insert({
          branch_id: ticket.branch_id,
          ticket_id: ticket.id,
          item_id: itemId,
          action: 'waste',
          reason_code: dto.reason_code,
          qty: dto.qty ?? item.quantity,
          note: dto.note ?? null,
          after_prep: afterPrep,
          downstream_status: 'pending_qlt',
          actor_user_id: user.claims.sub,
        })
        .returning<{ id: string }[]>('id');

      await this.settings.logEvent(trx, {
        branchId: ticket.branch_id,
        orderId: ticket.order_id,
        ticketId: ticket.id,
        itemId,
        stationId: ticket.station_id,
        type: 'report_waste',
        actor: user.claims.sub,
        payload: { reason_code: dto.reason_code, after_prep: afterPrep },
      });

      return {
        action_id: row.id,
        after_prep: afterPrep,
        downstream_status: 'pending_qlt',
      };
    });
  }
}
