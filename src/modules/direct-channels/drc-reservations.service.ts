import { randomInt } from 'node:crypto';

import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import type { DataScope } from '../../auth/authorization/data-scope';
import { assertBranchInScope } from '../../auth/authorization/data-scope';
import { DatabaseService } from '../../database/database.service';
import { CustomersService } from '../crm/customers/customers.service';

import { DrcSettingsService } from './drc-settings.service';
import type {
  AvailabilityQueryDto,
  CancelReservationDto,
  CreateReservationDto,
} from './dto/drc-public.dto';
import type {
  ReservationSettingsDto,
  ReservationsQueryDto,
  SetReservationStatusDto,
} from './dto/drc-admin.dto';
import { APP, isUnique } from './drc.constants';
import type { DrcSessionContext } from './drc.types';

export interface RsvSettings {
  branch_id: string;
  enabled: boolean;
  slot_minutes: number;
  duration_minutes: number;
  open_time: string;
  close_time: string;
  max_party_size: number;
  advance_days: number;
  min_notice_minutes: number;
  capacity_percent: number;
  /* Z1_GLUE: a booking holds a specific table (best fit), not only seats */
  table_binding: boolean;
  /* Z1_GLUE: turnover minutes kept free around a booking on the same table */
  table_buffer_minutes: number;
  /* Z1_GLUE: a booking still `booked` this long after its start becomes no_show (0 = never) */
  no_show_grace_minutes: number;
}

interface RsvRow {
  id: string;
  code: string;
  branch_id: string;
  session_id: string | null;
  customer_id: string | null;
  guest_name: string;
  guest_phone: string;
  party_size: number;
  starts_at: Date;
  ends_at: Date;
  table_id: string | null;
  status: string;
  notes: string | null;
  created_at: Date;
  late_minutes: number | null;
  status_changed_at: Date | null;
}

const DEFAULTS: Omit<RsvSettings, 'branch_id'> = {
  enabled: false,
  slot_minutes: 30,
  duration_minutes: 90,
  open_time: '10:00',
  close_time: '23:00',
  max_party_size: 12,
  advance_days: 30,
  min_notice_minutes: 60,
  capacity_percent: 80,
  table_binding: true,
  table_buffer_minutes: 0,
  no_show_grace_minutes: 20,
};

function view(row: RsvRow) {
  return {
    id: row.id,
    code: row.code,
    status: row.status,
    party_size: row.party_size,
    starts_at: row.starts_at,
    ends_at: row.ends_at,
    guest_name: row.guest_name,
    notes: row.notes,
    created_at: row.created_at,
    late_minutes: row.late_minutes ?? null,
    status_changed_at: row.status_changed_at ?? null,
  };
}

/* C18: the one step back is allowed (the staff pressed the wrong button) */
const NEXT: Record<string, string[]> = {
  booked: ['seated', 'no_show'],
  seated: ['completed', 'booked'],
  no_show: ['booked', 'seated'],
  completed: ['seated'],
};

/*
 * RSV (first cut, owner will expand the table model later): per-branch
 * opening window + slot grid, capacity = the seats of the active tables x
 * capacity_percent, availability per slot, create and cancel. A booking holds
 * seats, not a specific table (table_id stays NULL until the table model is
 * extended).
 */
@Injectable()
export class DrcReservationsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly settings: DrcSettingsService,
    private readonly customers: CustomersService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  async rsvSettings(branchId: string): Promise<RsvSettings> {
    const row = await this.db()('drc_reservation_settings')
      .withSchema(APP)
      .where({ branch_id: branchId })
      .select<RsvSettings[]>('*')
      .first();

    if (!row) return { branch_id: branchId, ...DEFAULTS };

    return {
      ...row,
      open_time: String(row.open_time).slice(0, 5),
      close_time: String(row.close_time).slice(0, 5),
    };
  }

  async updateSettings(
    branchId: string,
    dto: ReservationSettingsDto,
    scope: DataScope,
    userId: string,
  ) {
    assertBranchInScope(scope, branchId);
    await this.settings.branchById(branchId);

    const patch: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(dto)) {
      if (value !== undefined) patch[key] = value;
    }

    await this.db()('drc_reservation_settings')
      .withSchema(APP)
      .insert({
        branch_id: branchId,
        ...patch,
        updated_at: new Date(),
        updated_by: userId,
      })
      .onConflict('branch_id')
      .merge({ ...patch, updated_at: new Date(), updated_by: userId });

    return this.rsvSettings(branchId);
  }

  private async capacity(branchId: string, pct: number): Promise<number> {
    const row = await this.db()('tbl_tables')
      .withSchema(APP)
      .where({ branch_id: branchId, is_active: true })
      .sum<{ sum: string | null }[]>('seats as sum')
      .first();

    return Math.floor((Number(row?.sum ?? 0) * pct) / 100);
  }

  /* the slots of one local day with the seats still free */
  async availability(query: AvailabilityQueryDto) {
    const branch = await this.settings.branchByCode(query.branch_code);
    const s = await this.rsvSettings(branch.id);

    if (!s.enabled) {
      throw new NotFoundException({
        code: 'DRC_RESERVATIONS_DISABLED',
        message: 'This branch does not take reservations online.',
      });
    }

    if (query.party_size > s.max_party_size) {
      throw new UnprocessableEntityException({
        code: 'DRC_PARTY_TOO_LARGE',
        message: `The largest party that can book online is ${s.max_party_size}. Please call the restaurant.`,
        max_party_size: s.max_party_size,
      });
    }

    const capacity = await this.capacity(branch.id, s.capacity_percent);
    const res: {
      rows: { time: string; starts_at: Date; booked: number }[];
    } = await this.db().raw(
      `WITH slots AS (
         SELECT g.local_ts, (g.local_ts AT TIME ZONE ?::text) AS s
           FROM generate_series(
                  (?::date + ?::time),
                  (?::date + ?::time - make_interval(mins => ?)),
                  make_interval(mins => ?)) AS g(local_ts)
       )
       SELECT to_char(slots.local_ts, 'HH24:MI') AS time,
              slots.s AS starts_at,
              COALESCE((SELECT SUM(r.party_size) FROM ${APP}.drc_reservations r
                         WHERE r.branch_id = ? AND r.status = 'booked'
                           AND r.starts_at < slots.s + make_interval(mins => ?)
                           AND r.ends_at > slots.s), 0)::int AS booked
         FROM slots ORDER BY slots.s`,
      [
        branch.timezone_code,
        query.date,
        s.open_time,
        query.date,
        s.close_time,
        s.duration_minutes,
        s.slot_minutes,
        branch.id,
        s.duration_minutes,
      ],
    );
    const now = Date.now() + s.min_notice_minutes * 60_000;
    const horizon = Date.now() + s.advance_days * 86_400_000;
    const tablesLeft = s.table_binding
      ? await this.tablesLeft(
          branch.id,
          query.party_size,
          res.rows.map((r) => new Date(r.starts_at)),
          s,
        )
      : null;

    return {
      branch_code: branch.code,
      date: query.date,
      party_size: query.party_size,
      duration_minutes: s.duration_minutes,
      capacity_seats: capacity,
      /* C11: the limits the booking form needs */
      max_party_size: s.max_party_size,
      advance_days: s.advance_days,
      min_notice_minutes: s.min_notice_minutes,
      slots: res.rows.map((r, index) => {
        const left = capacity - r.booked;
        const t = new Date(r.starts_at).getTime();
        const tables = tablesLeft ? tablesLeft[index] : null;

        return {
          time: r.time,
          starts_at: r.starts_at,
          seats_left: Math.max(0, left),
          /* Z1_GLUE: free tables that fit the party (null when table binding is off) */
          tables_left: tables,
          available:
            left >= query.party_size &&
            (tables === null || tables > 0) &&
            t >= now &&
            t <= horizon,
        };
      }),
    };
  }

  /*
   * Z1_GLUE: per slot, the free tables that fit the party. A table is free when
   * no booked / seated reservation holds it in the slot (+ turnover buffer);
   * bookings that only hold seats (no table yet) are subtracted too, so the
   * count never promises a table that an old seats-only booking will need.
   */
  private async tablesLeft(
    branchId: string,
    party: number,
    starts: Date[],
    s: RsvSettings,
  ): Promise<number[]> {
    if (starts.length === 0) return [];

    const result: {
      rows: { s: Date; free_tables: number; unassigned: number }[];
    } = await this.db().raw(
      `SELECT t.s AS s,
              (SELECT count(*)::int FROM ${APP}.tbl_tables x
                WHERE x.branch_id = ? AND x.is_active AND x.status <> 'blocked' AND x.seats >= ?
                  AND NOT EXISTS (
                    SELECT 1 FROM ${APP}.drc_reservations r
                     WHERE r.table_id = x.id AND r.status IN ('booked', 'seated')
                       AND r.starts_at < t.s + make_interval(mins => ?) + make_interval(mins => ?)
                       AND r.ends_at + make_interval(mins => ?) > t.s)) AS free_tables,
              (SELECT count(*)::int FROM ${APP}.drc_reservations u
                WHERE u.branch_id = ? AND u.table_id IS NULL AND u.status = 'booked'
                  AND u.starts_at < t.s + make_interval(mins => ?)
                  AND u.ends_at > t.s) AS unassigned
         FROM unnest(string_to_array(?, ',')::timestamptz[]) AS t(s)`,
      [
        branchId,
        party,
        s.duration_minutes,
        s.table_buffer_minutes,
        s.table_buffer_minutes,
        branchId,
        s.duration_minutes,
        starts.map((d) => d.toISOString()).join(','),
      ],
    );
    const byTime = new Map<number, number>();

    for (const row of result.rows) {
      byTime.set(
        new Date(row.s).getTime(),
        Math.max(0, row.free_tables - row.unassigned),
      );
    }

    return starts.map((d) => byTime.get(d.getTime()) ?? 0);
  }

  async create(session: DrcSessionContext, dto: CreateReservationDto) {
    const branch = await this.settings.branchByCode(dto.branch_code);
    const s = await this.rsvSettings(branch.id);

    if (!s.enabled) {
      throw new NotFoundException({
        code: 'DRC_RESERVATIONS_DISABLED',
        message: 'This branch does not take reservations online.',
      });
    }

    if (dto.party_size > s.max_party_size) {
      throw new UnprocessableEntityException({
        code: 'DRC_PARTY_TOO_LARGE',
        message: `The largest party that can book online is ${s.max_party_size}.`,
        max_party_size: s.max_party_size,
      });
    }

    let name = dto.name?.trim() ?? null;
    let phone: string | null = dto.phone
      ? await this.customers.parsePhone(dto.phone)
      : null;

    if (session.customer_id) {
      const c = await this.db()('crm_customers')
        .withSchema(APP)
        .where({ id: session.customer_id })
        .select<{ name: string; phone: string }[]>('name', 'phone')
        .first();

      name = name ?? c?.name ?? null;
      phone = phone ?? c?.phone ?? null;
    }

    if (!name || !phone) {
      throw new UnprocessableEntityException({
        code: 'DRC_GUEST_CONTACT_REQUIRED',
        message: 'A booking needs a name and a phone.',
      });
    }

    const startsAt = new Date(dto.starts_at);
    const slots = await this.availability({
      branch_code: dto.branch_code,
      date: await this.localDate(branch.timezone_code, startsAt),
      party_size: dto.party_size,
    });
    const slot = slots.slots.find(
      (x) => new Date(x.starts_at).getTime() === startsAt.getTime(),
    );

    if (!slot) {
      throw new UnprocessableEntityException({
        code: 'DRC_SLOT_INVALID',
        message:
          'The time is not one of the slots of the branch. Use GET availability.',
      });
    }

    const capacity = await this.capacity(branch.id, s.capacity_percent);
    const endsAt = new Date(startsAt.getTime() + s.duration_minutes * 60_000);

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const code = String(randomInt(100000, 1000000));

      try {
        return await this.db().transaction(async (trx) => {
          /* one booking at a time per branch so two people cannot take the last seats */
          await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [
            `drc_rsv:${branch.id}`,
          ]);

          const used: { rows: { booked: number }[] } = await trx.raw(
            `SELECT COALESCE(SUM(party_size), 0)::int AS booked FROM ${APP}.drc_reservations
              WHERE branch_id = ? AND status = 'booked' AND starts_at < ? AND ends_at > ?`,
            [branch.id, endsAt, startsAt],
          );

          if (
            capacity - used.rows[0].booked < dto.party_size ||
            !slot.available
          ) {
            throw new ConflictException({
              code: 'DRC_SLOT_FULL',
              message: 'This slot is no longer available. Choose another time.',
            });
          }

          /* Z1_GLUE: the booking holds the smallest free table that fits (same advisory lock as above) */
          let tableId: string | null = null;

          if (s.table_binding) {
            const picked: { rows: { id: string }[] } = await trx.raw(
              `SELECT x.id FROM ${APP}.tbl_tables x
                WHERE x.branch_id = ? AND x.is_active AND x.status <> 'blocked' AND x.seats >= ?
                  AND NOT EXISTS (
                    SELECT 1 FROM ${APP}.drc_reservations r
                     WHERE r.table_id = x.id AND r.status IN ('booked', 'seated')
                       AND r.starts_at < ?::timestamptz + make_interval(mins => ?)
                       AND r.ends_at + make_interval(mins => ?) > ?::timestamptz)
                ORDER BY x.seats ASC, x.code ASC
                LIMIT 1`,
              [
                branch.id,
                dto.party_size,
                endsAt,
                s.table_buffer_minutes,
                s.table_buffer_minutes,
                startsAt,
              ],
            );

            if (picked.rows.length === 0) {
              throw new ConflictException({
                code: 'DRC_NO_TABLE_AVAILABLE',
                message:
                  'No table that fits this party is free at that time. Choose another time.',
              });
            }

            tableId = picked.rows[0].id;
          }

          const [row] = await trx('drc_reservations')
            .withSchema(APP)
            .insert({
              code,
              branch_id: branch.id,
              session_id: session.id,
              customer_id: session.customer_id,
              guest_name: name,
              guest_phone: phone,
              party_size: dto.party_size,
              starts_at: startsAt,
              ends_at: endsAt,
              notes: dto.notes ?? null,
              table_id: tableId,
              table_source: tableId ? 'auto' : null,
              table_assigned_at: tableId ? new Date() : null,
            })
            .returning<RsvRow[]>('*');

          return view(row);
        });
      } catch (error) {
        if (!isUnique(error)) throw error;
      }
    }

    throw new ConflictException({
      code: 'DRC_SLOT_FULL',
      message: 'Please retry.',
    });
  }

  private async localDate(tz: string, at: Date): Promise<string> {
    const res: { rows: { d: string }[] } = await this.db().raw(
      `SELECT to_char(?::timestamptz AT TIME ZONE ?::text, 'YYYY-MM-DD') AS d`,
      [at, tz],
    );

    return res.rows[0].d;
  }

  async mine(session: DrcSessionContext) {
    const rows = await this.db()('drc_reservations')
      .withSchema(APP)
      .where((b) => {
        if (session.customer_id)
          void b.where({ customer_id: session.customer_id });
        else void b.where({ session_id: session.id });
      })
      .orderBy('starts_at', 'desc')
      .limit(50)
      .select<RsvRow[]>('*');

    return rows.map(view);
  }

  /* the customer cancels his own; a guest needs the code AND the phone of the booking */
  async cancel(
    session: DrcSessionContext,
    code: string,
    dto: CancelReservationDto,
  ) {
    const row = await this.db()('drc_reservations')
      .withSchema(APP)
      .where({ code })
      .select<RsvRow[]>('*')
      .first();

    if (!row) throw this.notFound();

    const phone = dto.phone ? await this.customers.parsePhone(dto.phone) : null;
    const owner =
      (session.customer_id !== null &&
        row.customer_id === session.customer_id) ||
      row.session_id === session.id ||
      (phone !== null && phone === row.guest_phone);

    if (!owner) throw this.notFound();

    return this.doCancel(row, dto.reason ?? 'cancelled by the guest');
  }

  private notFound(): NotFoundException {
    return new NotFoundException({
      code: 'DRC_RESERVATION_NOT_FOUND',
      message: 'The reservation was not found.',
    });
  }

  private async doCancel(row: RsvRow, reason: string) {
    if (row.status !== 'booked') {
      throw new ConflictException({
        code: 'DRC_RESERVATION_NOT_CANCELLABLE',
        message: `The reservation is already ${row.status}.`,
      });
    }

    const [updated] = await this.db()('drc_reservations')
      .withSchema(APP)
      .where({ id: row.id, status: 'booked' })
      .update({
        status: 'cancelled',
        cancelled_at: new Date(),
        cancel_reason: reason.slice(0, 200),
      })
      .returning<RsvRow[]>('*');

    return view(updated ?? { ...row, status: 'cancelled' });
  }

  /* ---------------- staff ---------------- */

  async list(query: ReservationsQueryDto, scope: DataScope) {
    assertBranchInScope(scope, query.branch_id);

    const branch = await this.settings.branchById(query.branch_id);
    const q = this.db()('drc_reservations')
      .withSchema(APP)
      .where({ branch_id: query.branch_id })
      .orderBy('starts_at', 'asc');

    if (query.from || query.to) {
      const bad = (message: string) =>
        new UnprocessableEntityException({
          code: 'VALIDATION_FAILED',
          message,
        });

      if (!query.from || !query.to) {
        throw bad('from and to must be sent together.');
      }

      const days =
        (Date.parse(`${query.to}T00:00:00Z`) -
          Date.parse(`${query.from}T00:00:00Z`)) /
        86_400_000;

      if (Number.isNaN(days) || days < 0) {
        throw bad('to must be on or after from.');
      }

      if (days > 61) throw bad('The range is at most 62 days.');

      void q.whereRaw(
        'starts_at >= (?::date)::timestamp AT TIME ZONE ?::text AND starts_at < ((?::date) + 1)::timestamp AT TIME ZONE ?::text',
        [query.from, branch.timezone_code, query.to, branch.timezone_code],
      );
    } else if (query.date) {
      void q.whereRaw(
        'starts_at >= (?::date)::timestamp AT TIME ZONE ?::text AND starts_at < ((?::date) + 1)::timestamp AT TIME ZONE ?::text',
        [query.date, branch.timezone_code, query.date, branch.timezone_code],
      );
    }

    if (query.status) void q.where({ status: query.status });

    const rows = await q.select<RsvRow[]>('*');
    /* Z1_GLUE: the table each booking holds */
    const tableIds = [
      ...new Set(
        rows.map((r) => r.table_id).filter((v): v is string => v !== null),
      ),
    ];
    const tableCodes = new Map<string, string>();

    if (tableIds.length > 0) {
      const tables = await this.db()('tbl_tables')
        .withSchema(APP)
        .whereIn('id', tableIds)
        .select<{ id: string; code: string }[]>('id', 'code');

      for (const t of tables) tableCodes.set(t.id, t.code);
    }

    return rows.map((r) => ({
      ...view(r),
      /* C14: aliases the staff screens use */
      name: r.guest_name,
      customer_name: r.guest_name,
      phone: r.guest_phone,
      guest_phone: r.guest_phone,
      customer_id: r.customer_id,
      table_id: r.table_id,
      table_code: r.table_id ? (tableCodes.get(r.table_id) ?? null) : null,
    }));
  }

  /* C12: the message template the staff sends to a guest about a booking */
  async getMessage(branchId: string, scope: DataScope) {
    assertBranchInScope(scope, branchId);
    await this.settings.branchById(branchId);

    const row = await this.db()('drc_reservation_message')
      .withSchema(APP)
      .where({ branch_id: branchId })
      .select<
        {
          template: string;
          language: string | null;
          updated_at: Date;
        }[]
      >('template', 'language', 'updated_at')
      .first();

    return {
      branch_id: branchId,
      template: row?.template ?? '',
      language: row?.language ?? null,
      updated_at: row?.updated_at ?? null,
    };
  }

  async putMessage(
    branchId: string,
    body: { template?: unknown; language?: unknown },
    scope: DataScope,
    userId: string,
  ) {
    assertBranchInScope(scope, branchId);
    await this.settings.branchById(branchId);

    const template =
      typeof body.template === 'string' ? body.template.trim() : null;
    const language =
      body.language === undefined || body.language === null
        ? null
        : typeof body.language === 'string' &&
            /^[a-z]{2}(-[A-Za-z]{2})?$/.test(body.language)
          ? body.language
          : undefined;

    if (template === null || template.length > 1000 || language === undefined) {
      throw new UnprocessableEntityException({
        code: 'VALIDATION_FAILED',
        message:
          'template must be a text of at most 1000 characters; language (optional) like "ar" or "en".',
      });
    }

    await this.db()('drc_reservation_message')
      .withSchema(APP)
      .insert({
        branch_id: branchId,
        template,
        language,
        updated_at: new Date(),
        updated_by: userId,
      })
      .onConflict('branch_id')
      .merge();

    return this.getMessage(branchId, scope);
  }

  async cancelByStaff(
    id: string,
    scope: DataScope,
    reason: string | undefined,
  ) {
    const row = await this.db()('drc_reservations')
      .withSchema(APP)
      .where({ id })
      .select<RsvRow[]>('*')
      .first();

    if (!row) throw this.notFound();

    assertBranchInScope(scope, row.branch_id);

    return this.doCancel(row, reason ?? 'cancelled by staff');
  }

  async branchOf(id: string): Promise<string> {
    const row = await this.db()('drc_reservations')
      .withSchema(APP)
      .where({ id })
      .select<{ branch_id: string }[]>('branch_id')
      .first();

    if (!row) throw this.notFound();

    return row.branch_id;
  }

  /* C18: arrived / late note / no-show / left, every change logged */
  async setStatus(
    id: string,
    dto: SetReservationStatusDto,
    scope: DataScope,
    userId: string,
  ) {
    const bad = (message: string) =>
      new UnprocessableEntityException({ code: 'VALIDATION_FAILED', message });

    return this.db().transaction(async (trx) => {
      const row = await trx('drc_reservations')
        .withSchema(APP)
        .where({ id })
        .forUpdate()
        .select<RsvRow[]>('*')
        .first();

      if (!row) throw this.notFound();

      assertBranchInScope(scope, row.branch_id);

      if (row.status === 'cancelled') {
        throw new ConflictException({
          code: 'RESERVATION_CANCELLED',
          message: 'A cancelled reservation cannot be changed.',
        });
      }

      const hasLate = dto.late_minutes !== undefined;
      let late: number | null = row.late_minutes ?? null;

      if (hasLate) {
        if (dto.status !== 'booked' || row.status !== 'booked') {
          throw bad('late_minutes only goes with a booked reservation.');
        }

        late = dto.late_minutes ?? null;
      } else if (dto.status !== row.status) {
        late = null;
      }

      if (dto.status === row.status) {
        if (!hasLate) throw bad(`The reservation is already ${row.status}.`);
      } else {
        if (!NEXT[row.status]?.includes(dto.status)) {
          throw bad(`Cannot change from ${row.status} to ${dto.status}.`);
        }

        if (
          dto.status === 'no_show' &&
          new Date(row.starts_at).getTime() > Date.now()
        ) {
          throw bad('A reservation is a no-show only after its time.');
        }
      }

      const now = new Date();
      const [updated] = await trx('drc_reservations')
        .withSchema(APP)
        .where({ id })
        .update({
          status: dto.status,
          late_minutes: late,
          status_changed_at: now,
          status_changed_by: userId,
        })
        .returning<RsvRow[]>('*');

      await trx('drc_reservation_status_log')
        .withSchema(APP)
        .insert({
          reservation_id: id,
          from_status: row.status,
          to_status: dto.status,
          from_late_minutes: row.late_minutes ?? null,
          to_late_minutes: late,
          changed_by: userId,
          changed_at: now,
        });

      return view(updated);
    });
  }
}
