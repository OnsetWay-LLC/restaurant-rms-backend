import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import type { DataScope } from '../../auth/authorization/data-scope';
import { assertBranchInScope } from '../../auth/authorization/data-scope';
import { DatabaseService } from '../../database/database.service';
import { QrNotifyService } from '../pos/qr/qr-notify.service';
import { QrRequestsService } from '../pos/qr/qr-requests.service';
import type { LooseSessionContext } from '../pos/qr/qr.types';

import type {
  CatalogItemDto,
  CreateServiceCallDto,
  ServiceHistoryQueryDto,
  ServiceSettingsDto,
  UpdateCatalogItemDto,
} from './dto/drc-service.dto';
import { APP, errorMessage, isUnique } from './drc.constants';

export interface CatalogRow {
  id: string;
  branch_id: string;
  code: string;
  names: Record<string, string>;
  icon_key: string | null;
  group_key: string | null;
  default_qty: number;
  max_qty: number;
  sort_order: number;
  is_active: boolean;
}

export interface ServiceSettingsRow {
  branch_id: string;
  ring_interval_seconds: number;
  escalate_after_seconds: number;
  max_rings: number;
  allow_note: boolean;
}

interface LineRow {
  request_id: string;
  code: string;
  names: Record<string, string>;
  icon_key: string | null;
  quantity: number;
}

interface CallRow {
  id: string;
  branch_id: string;
  table_id: string;
  table_code: string;
  section_name: string;
  type: string;
  sub_type: string | null;
  note: string | null;
  status: string;
  press_count: number;
  created_at: Date;
  since: Date;
  is_red: boolean;
  escalated_at: Date | null;
  assigned_user_id: string | null;
  assigned_name: string | null;
  acknowledged_by: string | null;
  acknowledged_name: string | null;
  acknowledged_at: Date | null;
  resolved_at: Date | null;
  response_seconds: number | null;
  ring_count: number | null;
}

const DEFAULTS: {
  code: string;
  ar: string;
  en: string;
  icon: string;
  group: string;
  qty: number;
}[] = [
  {
    code: 'napkins',
    ar: 'مناديل',
    en: 'Napkins',
    icon: 'napkins',
    group: 'table',
    qty: 1,
  },
  {
    code: 'glasses',
    ar: 'كاسات',
    en: 'Glasses',
    icon: 'glass',
    group: 'table',
    qty: 1,
  },
  {
    code: 'plates',
    ar: 'صحون',
    en: 'Plates',
    icon: 'plate',
    group: 'table',
    qty: 1,
  },
  {
    code: 'cutlery',
    ar: 'أدوات الطعام',
    en: 'Cutlery',
    icon: 'cutlery',
    group: 'table',
    qty: 1,
  },
  {
    code: 'water',
    ar: 'مياه',
    en: 'Water',
    icon: 'water',
    group: 'drinks',
    qty: 2,
  },
  {
    code: 'coffee_pot',
    ar: 'دلة قهوة',
    en: 'Coffee pot',
    icon: 'coffee',
    group: 'coffee_tea',
    qty: 1,
  },
  {
    code: 'tea_pot',
    ar: 'براد شاي',
    en: 'Tea pot',
    icon: 'tea',
    group: 'coffee_tea',
    qty: 1,
  },
  {
    code: 'dates',
    ar: 'تمر',
    en: 'Dates',
    icon: 'dates',
    group: 'coffee_tea',
    qty: 1,
  },
];

const DEFAULT_SETTINGS = {
  ring_interval_seconds: 15,
  escalate_after_seconds: 60,
  max_rings: 40,
  allow_note: true,
};

function tzOk(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });

    return true;
  } catch {
    return false;
  }
}

/*
 * Table service-call feature (owner's video): configurable catalog of "what do
 * you need" requests with quantities, the call rings at the POS with the TABLE
 * NUMBER and the items until someone acknowledges, it escalates after N
 * seconds, and it records who answered and how fast.
 *
 * It EXTENDS the QR waiter requests: a guest call is a normal
 * qr_service_requests row (need_service/other, or call_waiter) so the existing
 * /public/qr/s/:session/requests, the waiter endpoints and the report keep
 * working; the qty lines and the ring state sit beside it.
 */
@Injectable()
export class DrcServiceCallsService {
  private readonly logger = new Logger(DrcServiceCallsService.name);

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly requests: QrRequestsService,
    private readonly notify: QrNotifyService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* ---------------- catalog (admin) ---------------- */

  async catalog(branchId: string, activeOnly: boolean): Promise<CatalogRow[]> {
    const q = this.db()('drc_service_catalog')
      .withSchema(APP)
      .where({ branch_id: branchId })
      .orderBy([{ column: 'sort_order' }, { column: 'created_at' }]);

    if (activeOnly) void q.where({ is_active: true });

    return q.select<CatalogRow[]>('*');
  }

  private checkNames(names: Record<string, string>): void {
    const values = Object.values(names);

    if (
      values.length === 0 ||
      values.some(
        (v) => typeof v !== 'string' || v.trim() === '' || v.length > 60,
      )
    ) {
      throw new UnprocessableEntityException({
        code: 'DRC_SERVICE_NAMES_INVALID',
        message:
          'names must hold at least one non-empty text (max 60 chars), e.g. {"ar":"مناديل","en":"Napkins"}.',
      });
    }
  }

  async createCatalogItem(
    dto: CatalogItemDto,
    scope: DataScope,
  ): Promise<CatalogRow> {
    assertBranchInScope(scope, dto.branch_id);
    this.checkNames(dto.names);

    const def = dto.default_qty ?? 1;
    const max = dto.max_qty ?? Math.max(10, def);

    if (max < def) {
      throw new UnprocessableEntityException({
        code: 'DRC_SERVICE_QTY_INVALID',
        message: 'max_qty must be at least default_qty.',
      });
    }

    try {
      const [row] = await this.db()('drc_service_catalog')
        .withSchema(APP)
        .insert({
          branch_id: dto.branch_id,
          code: dto.code,
          names: JSON.stringify(dto.names),
          icon_key: dto.icon_key ?? null,
          group_key: dto.group_key ?? null,
          default_qty: def,
          max_qty: max,
          sort_order: dto.sort_order ?? 0,
          is_active: dto.is_active ?? true,
        })
        .returning<CatalogRow[]>('*');

      return row;
    } catch (error) {
      if (isUnique(error)) {
        throw new ConflictException({
          code: 'DRC_SERVICE_CODE_EXISTS',
          message: 'This code already exists in the branch catalog.',
        });
      }

      throw error;
    }
  }

  private async loadCatalog(id: string, scope: DataScope): Promise<CatalogRow> {
    const row = await this.db()('drc_service_catalog')
      .withSchema(APP)
      .where({ id })
      .select<CatalogRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'DRC_SERVICE_ITEM_NOT_FOUND',
        message: 'The catalog item was not found.',
      });
    }

    assertBranchInScope(scope, row.branch_id);

    return row;
  }

  async updateCatalogItem(
    id: string,
    dto: UpdateCatalogItemDto,
    scope: DataScope,
  ): Promise<CatalogRow> {
    const row = await this.loadCatalog(id, scope);
    const patch: Record<string, unknown> = { updated_at: new Date() };

    if (dto.names !== undefined) {
      this.checkNames(dto.names);
      patch.names = JSON.stringify(dto.names);
    }

    for (const key of [
      'icon_key',
      'group_key',
      'default_qty',
      'max_qty',
      'sort_order',
      'is_active',
    ] as const) {
      if (dto[key] !== undefined) patch[key] = dto[key];
    }

    const def = dto.default_qty ?? row.default_qty;
    const max = dto.max_qty ?? row.max_qty;

    if (max < def) {
      throw new UnprocessableEntityException({
        code: 'DRC_SERVICE_QTY_INVALID',
        message: 'max_qty must be at least default_qty.',
      });
    }

    const [updated] = await this.db()('drc_service_catalog')
      .withSchema(APP)
      .where({ id })
      .update(patch)
      .returning<CatalogRow[]>('*');

    return updated;
  }

  async deleteCatalogItem(
    id: string,
    scope: DataScope,
  ): Promise<{ deleted: true }> {
    await this.loadCatalog(id, scope);
    await this.db()('drc_service_catalog')
      .withSchema(APP)
      .where({ id })
      .delete();

    return { deleted: true };
  }

  /* the ready-made list of the video: napkins, glasses, plates, water, coffee set ... (skips codes that exist) */
  async seedDefaults(
    branchId: string,
    scope: DataScope,
  ): Promise<CatalogRow[]> {
    assertBranchInScope(scope, branchId);

    let order = 0;

    for (const d of DEFAULTS) {
      order += 10;
      await this.db()('drc_service_catalog')
        .withSchema(APP)
        .insert({
          branch_id: branchId,
          code: d.code,
          names: JSON.stringify({ ar: d.ar, en: d.en }),
          icon_key: d.icon,
          group_key: d.group,
          default_qty: d.qty,
          max_qty: 10,
          sort_order: order,
        })
        .onConflict(this.db().raw('(branch_id, lower(code))'))
        .ignore();
    }

    return this.catalog(branchId, false);
  }

  /* ---------------- settings ---------------- */

  async settings(branchId: string): Promise<ServiceSettingsRow> {
    const row = await this.db()('drc_service_settings')
      .withSchema(APP)
      .where({ branch_id: branchId })
      .select<ServiceSettingsRow[]>('*')
      .first();

    return row ?? { branch_id: branchId, ...DEFAULT_SETTINGS };
  }

  async updateSettings(
    branchId: string,
    dto: ServiceSettingsDto,
    scope: DataScope,
    userId: string,
  ): Promise<ServiceSettingsRow> {
    assertBranchInScope(scope, branchId);

    const patch: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(dto)) {
      if (value !== undefined) patch[key] = value;
    }

    await this.db()('drc_service_settings')
      .withSchema(APP)
      .insert({
        branch_id: branchId,
        ...patch,
        updated_at: new Date(),
        updated_by: userId,
      })
      .onConflict('branch_id')
      .merge({ ...patch, updated_at: new Date(), updated_by: userId });

    return this.settings(branchId);
  }

  /* ---------------- guest side ---------------- */

  async guestCatalog(ctx: LooseSessionContext) {
    const [items, settings] = await Promise.all([
      this.catalog(ctx.table.branch_id, true),
      this.settings(ctx.table.branch_id),
    ]);

    return {
      table: { id: ctx.table.id, code: ctx.table.code },
      allow_note: settings.allow_note,
      items: items.map((i) => ({
        id: i.id,
        code: i.code,
        names: i.names,
        icon_key: i.icon_key,
        group_key: i.group_key,
        default_qty: i.default_qty,
        max_qty: i.max_qty,
      })),
    };
  }

  async create(ctx: LooseSessionContext, dto: CreateServiceCallDto) {
    const items = dto.items ?? [];

    if (items.length === 0 && dto.call_waiter !== true) {
      throw new UnprocessableEntityException({
        code: 'DRC_SERVICE_EMPTY',
        message: 'Choose at least one item or call the waiter.',
      });
    }

    const settings = await this.settings(ctx.table.branch_id);
    const note = settings.allow_note ? dto.note : undefined;
    const results: { request_id: string; type: string; repeated: boolean }[] =
      [];

    if (items.length > 0) {
      const ids = [...new Set(items.map((i) => i.catalog_id))];
      const catalog = await this.db()('drc_service_catalog')
        .withSchema(APP)
        .where({ branch_id: ctx.table.branch_id, is_active: true })
        .whereIn('id', ids)
        .select<CatalogRow[]>('*');
      const byId = new Map(catalog.map((c) => [c.id, c]));

      for (const id of ids) {
        if (!byId.has(id)) {
          throw new UnprocessableEntityException({
            code: 'DRC_SERVICE_ITEM_NOT_FOUND',
            message: 'A requested item is not on this branch catalog.',
            catalog_id: id,
          });
        }
      }

      const request = await this.requests.create(ctx, {
        type: 'need_service',
        sub_type: 'other',
        note,
        device_id: dto.device_id,
      });

      await this.db().transaction(async (trx) => {
        for (const item of items) {
          const c = byId.get(item.catalog_id) as CatalogRow;

          /* a repeat press ADDS to the open request, capped at the item's max */
          await trx.raw(
            `INSERT INTO ${APP}.drc_service_call_lines (request_id, catalog_id, code, names, icon_key, quantity)
             VALUES (?, ?, ?, ?::jsonb, ?, LEAST(?, ?))
             ON CONFLICT (request_id, code) DO UPDATE
               SET quantity = LEAST(${APP}.drc_service_call_lines.quantity + EXCLUDED.quantity, ?),
                   updated_at = now()`,
            [
              request.id,
              c.id,
              c.code,
              JSON.stringify(c.names),
              c.icon_key,
              item.quantity,
              c.max_qty,
              c.max_qty,
            ],
          );
        }
      });
      await this.ensureState(request.id, ctx.table.branch_id);
      await this.announce(
        request.id,
        request.repeated ? 'request_repeat' : 'request_new',
        ctx.table.code,
        ctx.table.branch_id,
        ctx.table.id,
        request.repeated,
      );
      results.push({
        request_id: request.id,
        type: 'need_service',
        repeated: request.repeated,
      });
    }

    if (dto.call_waiter === true) {
      const request = await this.requests.create(ctx, {
        type: 'call_waiter',
        note: items.length === 0 ? note : undefined,
        device_id: dto.device_id,
      });

      await this.ensureState(request.id, ctx.table.branch_id);
      results.push({
        request_id: request.id,
        type: 'call_waiter',
        repeated: request.repeated,
      });
    }

    return {
      table: { id: ctx.table.id, code: ctx.table.code },
      calls: await this.activeForTable(ctx.table.id),
      created: results,
    };
  }

  /* what the guest phone shows: the table's active calls, who answered and since when */
  async activeForTable(tableId: string) {
    const rows = await this.callQuery()
      .where('r.table_id', tableId)
      .whereIn('r.status', ['pending', 'acknowledged'])
      .orderBy('r.created_at', 'asc')
      .select<CallRow[]>(this.columns());
    const lines = await this.linesFor(rows.map((r) => r.id));

    return rows.map((r) => ({
      id: r.id,
      type: r.type,
      status: r.status,
      note: r.note,
      lines: lines.get(r.id) ?? [],
      created_at: r.created_at,
      acknowledged_at: r.acknowledged_at,
      /* only the first name is shown to the guest */
      answered_by: r.acknowledged_name
        ? r.acknowledged_name.split(' ')[0]
        : null,
      response_seconds: r.response_seconds,
    }));
  }

  /* ---------------- staff side ---------------- */

  private callQuery(): Knex.QueryBuilder {
    return this.db()('qr_service_requests as r')
      .withSchema(APP)
      .join('tbl_tables as t', 't.id', 'r.table_id')
      .join('tbl_sections as s', 's.id', 't.section_id')
      .leftJoin('sec_users as a', 'a.id', 'r.assigned_user_id')
      .leftJoin('sec_users as k', 'k.id', 'r.acknowledged_by')
      .leftJoin('drc_service_call_state as st', 'st.request_id', 'r.id');
  }

  private columns(): string[] {
    return [
      'r.id',
      'r.branch_id',
      'r.table_id',
      't.code as table_code',
      's.name as section_name',
      'r.type',
      'r.sub_type',
      'r.note',
      'r.status',
      'r.press_count',
      'r.created_at',
      'r.since',
      'r.is_red',
      'r.escalated_at',
      'r.assigned_user_id',
      'a.full_name as assigned_name',
      'r.acknowledged_by',
      'k.full_name as acknowledged_name',
      'r.acknowledged_at',
      'r.resolved_at',
      'r.response_seconds',
      'st.ring_count',
    ];
  }

  private async linesFor(ids: string[]): Promise<
    Map<
      string,
      {
        code: string;
        names: Record<string, string>;
        icon_key: string | null;
        quantity: number;
      }[]
    >
  > {
    const out = new Map<
      string,
      {
        code: string;
        names: Record<string, string>;
        icon_key: string | null;
        quantity: number;
      }[]
    >();

    if (ids.length === 0) return out;

    const rows = await this.db()('drc_service_call_lines')
      .withSchema(APP)
      .whereIn('request_id', ids)
      .orderBy('created_at', 'asc')
      .select<LineRow[]>('request_id', 'code', 'names', 'icon_key', 'quantity');

    for (const row of rows) {
      const list = out.get(row.request_id) ?? [];

      list.push({
        code: row.code,
        names: row.names,
        icon_key: row.icon_key,
        quantity: row.quantity,
      });
      out.set(row.request_id, list);
    }

    return out;
  }

  /* active calls of a branch with TABLE NUMBER, items, ring count, red flag (what the POS rings with) */
  async snapshot(branchId: string, scope: DataScope) {
    assertBranchInScope(scope, branchId);

    const rows = await this.callQuery()
      .where('r.branch_id', branchId)
      .whereIn('r.status', ['pending', 'acknowledged'])
      .orderBy([
        { column: 'r.is_red', order: 'desc' },
        { column: 'r.created_at' },
      ])
      .select<CallRow[]>(this.columns());
    const lines = await this.linesFor(rows.map((r) => r.id));
    const settings = await this.settings(branchId);

    return {
      branch_id: branchId,
      ring_interval_seconds: settings.ring_interval_seconds,
      calls: rows.map((r) => ({
        id: r.id,
        table_id: r.table_id,
        table_code: r.table_code,
        section_name: r.section_name,
        type: r.type,
        note: r.note,
        status: r.status,
        /* true = the POS must be ringing for this call */
        ringing: r.status === 'pending',
        ring_count: r.ring_count ?? 0,
        is_red: r.is_red,
        press_count: r.press_count,
        created_at: r.created_at,
        lines: lines.get(r.id) ?? [],
        assigned_user_id: r.assigned_user_id,
        assigned_name: r.assigned_name,
        answered_by_id: r.acknowledged_by,
        answered_by: r.acknowledged_name,
        acknowledged_at: r.acknowledged_at,
        response_seconds: r.response_seconds,
      })),
    };
  }

  async acknowledge(
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    await this.requests.acknowledge(id, user, scope);

    return this.one(id);
  }

  async resolve(id: string, user: AuthenticatedUserContext, scope: DataScope) {
    await this.requests.resolve(id, user, scope);

    return this.one(id);
  }

  private async one(id: string) {
    const row = await this.callQuery()
      .where('r.id', id)
      .select<CallRow[]>(this.columns())
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'QR_REQUEST_NOT_FOUND',
        message: 'Request was not found.',
      });
    }

    const lines = await this.linesFor([id]);

    return {
      id: row.id,
      table_code: row.table_code,
      status: row.status,
      lines: lines.get(id) ?? [],
      answered_by_id: row.acknowledged_by,
      answered_by: row.acknowledged_name,
      acknowledged_at: row.acknowledged_at,
      resolved_at: row.resolved_at,
      response_seconds: row.response_seconds,
    };
  }

  /* history with who answered and how fast */
  async history(query: ServiceHistoryQueryDto, scope: DataScope) {
    assertBranchInScope(scope, query.branch_id);

    const tz = this.zone(query.tz);
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const build = () => {
      const q = this.callQuery().where('r.branch_id', query.branch_id);

      if (query.from)
        void q.whereRaw('r.created_at >= (?::date)::timestamp AT TIME ZONE ?', [
          query.from,
          tz,
        ]);
      if (query.to)
        void q.whereRaw(
          'r.created_at < ((?::date) + 1)::timestamp AT TIME ZONE ?',
          [query.to, tz],
        );

      return q;
    };
    const total = await build()
      .count<{ count: string }[]>('r.id as count')
      .first();
    const rows = await build()
      .orderBy('r.created_at', 'desc')
      .limit(limit)
      .offset((page - 1) * limit)
      .select<CallRow[]>(this.columns());
    const lines = await this.linesFor(rows.map((r) => r.id));

    return {
      page,
      limit,
      total: Number(total?.count ?? 0),
      items: rows.map((r) => ({
        id: r.id,
        table_code: r.table_code,
        type: r.type,
        status: r.status,
        lines: lines.get(r.id) ?? [],
        created_at: r.created_at,
        answered_by_id: r.acknowledged_by,
        answered_by: r.acknowledged_name,
        acknowledged_at: r.acknowledged_at,
        resolved_at: r.resolved_at,
        response_seconds: r.response_seconds,
        escalated: r.escalated_at !== null,
        ring_count: r.ring_count ?? 0,
      })),
    };
  }

  private zone(tz: string | undefined): string {
    const value = tz ?? 'Asia/Amman';

    if (!tzOk(value)) {
      throw new UnprocessableEntityException({
        code: 'QR_BAD_TIMEZONE',
        message: 'Unknown time zone.',
      });
    }

    return value;
  }

  /* response-time report: per waiter, per hour, items asked for, unanswered/escalated */
  async report(query: ServiceHistoryQueryDto, scope: DataScope) {
    assertBranchInScope(scope, query.branch_id);

    const tz = this.zone(query.tz);
    const from =
      query.from ??
      new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);
    const to = query.to ?? new Date().toISOString().slice(0, 10);
    const range = `r.branch_id = ? AND r.created_at >= (?::date)::timestamp AT TIME ZONE ? AND r.created_at < ((?::date) + 1)::timestamp AT TIME ZONE ?`;
    const args = [query.branch_id, from, tz, to, tz];
    const overall: {
      rows: {
        total: number;
        answered: number;
        unanswered: number;
        escalated: number;
        avg_seconds: string | null;
        max_seconds: number | null;
        p90_seconds: string | null;
      }[];
    } = await this.db().raw(
      `SELECT count(*)::int AS total,
                count(*) FILTER (WHERE r.acknowledged_at IS NOT NULL)::int AS answered,
                count(*) FILTER (WHERE r.acknowledged_at IS NULL AND r.status IN ('pending','cancelled'))::int AS unanswered,
                count(*) FILTER (WHERE r.escalated_at IS NOT NULL)::int AS escalated,
                round(avg(r.response_seconds)::numeric, 1)::text AS avg_seconds,
                max(r.response_seconds)::int AS max_seconds,
                round((percentile_cont(0.9) WITHIN GROUP (ORDER BY r.response_seconds))::numeric, 1)::text AS p90_seconds
           FROM ${APP}.qr_service_requests r WHERE ${range}`,
      args,
    );
    const perWaiter: {
      rows: {
        user_id: string | null;
        name: string | null;
        answered: number;
        avg_seconds: string | null;
        max_seconds: number | null;
      }[];
    } = await this.db().raw(
      `SELECT r.acknowledged_by AS user_id, u.full_name AS name,
                count(*)::int AS answered,
                round(avg(r.response_seconds)::numeric, 1)::text AS avg_seconds,
                max(r.response_seconds)::int AS max_seconds
           FROM ${APP}.qr_service_requests r
           LEFT JOIN ${APP}.sec_users u ON u.id = r.acknowledged_by
          WHERE ${range} AND r.acknowledged_at IS NOT NULL
          GROUP BY r.acknowledged_by, u.full_name
          ORDER BY answered DESC`,
      args,
    );
    const perHour: {
      rows: { hour: number; calls: number; avg_seconds: string | null }[];
    } = await this.db().raw(
      `SELECT extract(hour FROM r.created_at AT TIME ZONE ?)::int AS hour,
                count(*)::int AS calls,
                round(avg(r.response_seconds)::numeric, 1)::text AS avg_seconds
           FROM ${APP}.qr_service_requests r WHERE ${range}
          GROUP BY 1 ORDER BY 1`,
      [tz, ...args],
    );
    const items: {
      rows: {
        code: string;
        names: Record<string, string>;
        times: number;
        total_quantity: number;
      }[];
    } = await this.db().raw(
      `SELECT l.code, (array_agg(l.names))[1] AS names, count(*)::int AS times, sum(l.quantity)::int AS total_quantity
           FROM ${APP}.drc_service_call_lines l
           JOIN ${APP}.qr_service_requests r ON r.id = l.request_id
          WHERE ${range}
          GROUP BY l.code ORDER BY times DESC`,
      args,
    );

    return {
      branch_id: query.branch_id,
      from,
      to,
      tz,
      overall: overall.rows[0],
      per_waiter: perWaiter.rows,
      per_hour: perHour.rows,
      items_requested: items.rows,
    };
  }

  /* ---------------- ring / escalation (job) ---------------- */

  private async ensureState(
    requestId: string,
    branchId: string,
  ): Promise<void> {
    await this.db()('drc_service_call_state')
      .withSchema(APP)
      .insert({ request_id: requestId, branch_id: branchId })
      .onConflict('request_id')
      .ignore();
  }

  private async lineText(requestId: string): Promise<string> {
    const rows = await this.db()('drc_service_call_lines')
      .withSchema(APP)
      .where({ request_id: requestId })
      .orderBy('created_at', 'asc')
      .select<LineRow[]>('request_id', 'code', 'names', 'icon_key', 'quantity');

    return rows
      .map(
        (l) =>
          `${l.names.en ?? l.names.ar ?? l.code}${l.quantity > 1 ? ` x${l.quantity}` : ''}`,
      )
      .join(', ');
  }

  private async announce(
    requestId: string,
    kind: string,
    tableCode: string,
    branchId: string,
    tableId: string,
    repeated: boolean,
    ring?: number,
  ): Promise<void> {
    const text = await this.lineText(requestId);
    const row = await this.db()('qr_service_requests')
      .withSchema(APP)
      .where({ id: requestId })
      .select<{ assigned_user_id: string | null }[]>('assigned_user_id')
      .first();

    await this.notify.push({
      branchId,
      kind,
      severity: repeated || (ring ?? 0) > 0 ? 'warning' : 'info',
      title: `Table ${tableCode}: ${text || 'calling the waiter'}`,
      targetRole: 'waiter',
      targetUserId: row?.assigned_user_id ?? null,
      tableId,
      requestId,
      payload: { ring_count: ring ?? 0, table_code: tableCode, items: text },
    });
  }

  /*
   * Every tick: (1) make sure every pending call has a ring state, (2) ring
   * again (a new notification the POS plays a sound for) every
   * ring_interval_seconds until acknowledged or max_rings, (3) escalate to the
   * manager after escalate_after_seconds. Returns how many rings were sent.
   */
  async ringTick(): Promise<number> {
    await this.db().raw(
      `INSERT INTO ${APP}.drc_service_call_state (request_id, branch_id)
       SELECT r.id, r.branch_id FROM ${APP}.qr_service_requests r
        WHERE r.status = 'pending' AND r.created_at > now() - interval '1 day'
       ON CONFLICT (request_id) DO NOTHING`,
    );

    const due: {
      rows: {
        id: string;
        branch_id: string;
        table_id: string;
        table_code: string;
        ring_count: number;
        max_rings: number;
        escalate_after_seconds: number;
        escalated_at: Date | null;
        age_seconds: number;
      }[];
    } = await this.db().raw(
      `SELECT r.id, r.branch_id, r.table_id, t.code AS table_code, st.ring_count,
              COALESCE(s.max_rings, ?)::int AS max_rings,
              COALESCE(s.escalate_after_seconds, ?)::int AS escalate_after_seconds,
              r.escalated_at,
              EXTRACT(EPOCH FROM (now() - r.created_at))::int AS age_seconds
         FROM ${APP}.qr_service_requests r
         JOIN ${APP}.tbl_tables t ON t.id = r.table_id
         JOIN ${APP}.drc_service_call_state st ON st.request_id = r.id
         LEFT JOIN ${APP}.drc_service_settings s ON s.branch_id = r.branch_id
        WHERE r.status = 'pending'
          AND NOT st.ring_stopped
          AND COALESCE(st.last_ring_at, r.created_at)
              <= now() - make_interval(secs => COALESCE(s.ring_interval_seconds, ?))`,
      [
        DEFAULT_SETTINGS.max_rings,
        DEFAULT_SETTINGS.escalate_after_seconds,
        DEFAULT_SETTINGS.ring_interval_seconds,
      ],
    );
    let rings = 0;

    for (const call of due.rows) {
      try {
        if (call.ring_count >= call.max_rings) {
          await this.db()('drc_service_call_state')
            .withSchema(APP)
            .where({ request_id: call.id })
            .update({ ring_stopped: true });
          continue;
        }

        const claimed = await this.db()('drc_service_call_state')
          .withSchema(APP)
          .where({ request_id: call.id, ring_count: call.ring_count })
          .update({ ring_count: call.ring_count + 1, last_ring_at: new Date() })
          .returning<{ request_id: string }[]>('request_id');

        if (claimed.length === 0) continue;

        rings += 1;

        if (
          call.escalated_at === null &&
          call.age_seconds >= call.escalate_after_seconds
        ) {
          const marked = await this.db()('qr_service_requests')
            .withSchema(APP)
            .where({ id: call.id, status: 'pending' })
            .whereNull('escalated_at')
            .update({ escalated_at: new Date(), is_red: true })
            .returning<{ id: string }[]>('id');

          if (marked.length > 0) {
            await this.notify.push({
              branchId: call.branch_id,
              kind: 'request_escalated',
              severity: 'red',
              title: `Table ${call.table_code}: nobody answered for ${call.age_seconds} s - ${(await this.lineText(call.id)) || 'calling the waiter'}`,
              targetRole: 'manager',
              tableId: call.table_id,
              requestId: call.id,
            });
          }
        }

        await this.announce(
          call.id,
          'request_ring',
          call.table_code,
          call.branch_id,
          call.table_id,
          false,
          call.ring_count + 1,
        );
      } catch (error) {
        this.logger.warn(`Ring of ${call.id} failed: ${errorMessage(error)}`);
      }
    }

    return rings;
  }
}
