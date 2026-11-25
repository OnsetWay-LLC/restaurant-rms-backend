import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationBootstrap,
  OnApplicationShutdown,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import type { DataScope } from '../../auth/authorization/data-scope';
import { assertBranchInScope } from '../../auth/authorization/data-scope';
import { DatabaseService } from '../../database/database.service';

import { DrcReservationsService } from './drc-reservations.service';
import type {
  AssignTableDto,
  AutoAssignDto,
  FloorQueryDto,
  SeatReservationDto,
} from './dto/drc-glue.dto';
import { APP, errorMessage } from './drc.constants';

interface ReservationRow {
  id: string;
  code: string;
  branch_id: string;
  guest_name: string;
  guest_phone: string;
  party_size: number;
  starts_at: Date;
  ends_at: Date;
  status: string;
  table_id: string | null;
  table_source: string | null;
  table_assigned_at: Date | null;
  seated_at: Date | null;
  notes: string | null;
}

interface TableRow {
  id: string;
  branch_id: string;
  code: string;
  seats: number;
  status: string;
  is_active: boolean;
  section_name: string | null;
}

export interface ReservationTableView {
  id: string;
  code: string;
  status: string;
  party_size: number;
  starts_at: Date;
  ends_at: Date;
  guest_name: string;
  guest_phone: string;
  notes: string | null;
  table_id: string | null;
  table_code: string | null;
  table_source: string | null;
  seated_at: Date | null;
}

export interface FloorTable {
  table_id: string;
  code: string;
  seats: number;
  section: string | null;
  /* the POS state of the table */
  table_status: string;
  /* free | reserved_soon | reserved_now | seated */
  state: 'free' | 'reserved_soon' | 'reserved_now' | 'seated';
  reservation: ReservationTableView | null;
}

export interface FloorView {
  branch_id: string;
  at: string;
  horizon_minutes: number;
  tables: FloorTable[];
  unassigned: ReservationTableView[];
}

export interface AutoAssignResult {
  assigned: number;
  still_unassigned: {
    reservation_id: string;
    code: string;
    party_size: number;
    starts_at: Date;
  }[];
}

const TICK_MS = 60_000;

/*
 * Z1_GLUE: a reservation holds a TABLE, not only seats. With the branch switch
 * drc_reservation_settings.table_binding ON (default) the public booking picks
 * the smallest free table that fits the party (best fit) and keeps it for the
 * slot (+ table_buffer_minutes turnover on both sides); availability only
 * offers slots with such a table. Staff can move a booking to another table,
 * release it, seat the party, mark a no-show or complete it, see the floor at
 * any moment, and auto-assign the older bookings that only hold seats.
 * Bookings that are still `booked` after starts_at + no_show_grace_minutes
 * (default 20, 0 = never) become `no_show` (job, 60 s), which frees the table.
 * Every table decision is taken under the same per-branch advisory lock as the
 * public booking, so two people never get the same table.
 */
@Injectable()
export class DrcReservationTablesService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(DrcReservationTablesService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly reservations: DrcReservationsService,
  ) {}

  onApplicationBootstrap(): void {
    if (process.env.DRC_JOBS_DISABLED === 'true') return;

    this.timer = setInterval(() => {
      void this.tick();
    }, TICK_MS);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);

    this.timer = null;
  }

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  async tick(): Promise<void> {
    if (this.running) return;

    this.running = true;

    try {
      const n = await this.markNoShows();

      if (n > 0) this.logger.log(`${n} reservation(s) marked as no-show.`);
    } catch (error) {
      this.logger.warn(`Reservation job failed: ${errorMessage(error)}`);
    } finally {
      this.running = false;
    }
  }

  /* booked reservations whose start + grace has passed */
  async markNoShows(): Promise<number> {
    const result = await this.db().raw<{ rows: { id: string }[] }>(
      `UPDATE ${APP}.drc_reservations r
          SET status = 'no_show', closed_at = now()
        WHERE r.status = 'booked'
          AND COALESCE((SELECT s.no_show_grace_minutes FROM ${APP}.drc_reservation_settings s WHERE s.branch_id = r.branch_id), 20) > 0
          AND r.starts_at + make_interval(mins => COALESCE((SELECT s.no_show_grace_minutes FROM ${APP}.drc_reservation_settings s WHERE s.branch_id = r.branch_id), 20)) < now()
       RETURNING r.id`,
    );

    return result.rows.length;
  }

  /* ------------------------------ helpers ------------------------------ */

  private notFound(): NotFoundException {
    return new NotFoundException({
      code: 'DRC_RESERVATION_NOT_FOUND',
      message: 'The reservation was not found.',
    });
  }

  private async load(
    db: Knex | Knex.Transaction,
    id: string,
  ): Promise<ReservationRow> {
    const row = await db('drc_reservations')
      .withSchema(APP)
      .where({ id })
      .select<ReservationRow[]>('*')
      .first();

    if (!row) throw this.notFound();

    return row;
  }

  private async lockBranch(
    trx: Knex.Transaction,
    branchId: string,
  ): Promise<void> {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [
      `drc_rsv:${branchId}`,
    ]);
  }

  private async tableOf(
    db: Knex | Knex.Transaction,
    tableId: string,
    branchId: string,
  ): Promise<TableRow> {
    const row = await db('tbl_tables as t')
      .withSchema(APP)
      .leftJoin('tbl_sections as s', 's.id', 't.section_id')
      .where('t.id', tableId)
      .select<TableRow[]>(
        't.id',
        't.branch_id',
        't.code',
        't.seats',
        't.status',
        't.is_active',
        's.name as section_name',
      )
      .first();

    if (!row || row.branch_id !== branchId) {
      throw new UnprocessableEntityException({
        code: 'DRC_TABLE_NOT_FOUND',
        message: 'The table does not exist in the branch of this reservation.',
      });
    }

    return row;
  }

  /* is another booking holding this table in [start, end) (with the turnover buffer)? */
  private async tableBusy(
    db: Knex | Knex.Transaction,
    tableId: string,
    start: Date,
    end: Date,
    buffer: number,
    ignoreId: string | null,
  ): Promise<boolean> {
    const result = await db.raw<{ rows: { n: number }[] }>(
      `SELECT count(*)::int AS n FROM ${APP}.drc_reservations r
        WHERE r.table_id = ? AND r.status IN ('booked', 'seated')
          AND (?::uuid IS NULL OR r.id <> ?::uuid)
          AND r.starts_at < ?::timestamptz + make_interval(mins => ?)
          AND r.ends_at + make_interval(mins => ?) > ?::timestamptz`,
      [tableId, ignoreId, ignoreId, end, buffer, buffer, start],
    );

    return (result.rows[0]?.n ?? 0) > 0;
  }

  /* the smallest free table that fits the party, or null */
  async pickTable(
    db: Knex | Knex.Transaction,
    branchId: string,
    party: number,
    start: Date,
    end: Date,
    buffer: number,
    ignoreId: string | null,
  ): Promise<{ id: string; code: string } | null> {
    const result = await db.raw<{ rows: { id: string; code: string }[] }>(
      `SELECT x.id, x.code FROM ${APP}.tbl_tables x
        WHERE x.branch_id = ? AND x.is_active AND x.status <> 'blocked' AND x.seats >= ?
          AND NOT EXISTS (
            SELECT 1 FROM ${APP}.drc_reservations r
             WHERE r.table_id = x.id AND r.status IN ('booked', 'seated')
               AND (?::uuid IS NULL OR r.id <> ?::uuid)
               AND r.starts_at < ?::timestamptz + make_interval(mins => ?)
               AND r.ends_at + make_interval(mins => ?) > ?::timestamptz)
        ORDER BY x.seats ASC, x.code ASC
        LIMIT 1`,
      [branchId, party, ignoreId, ignoreId, end, buffer, buffer, start],
    );

    return result.rows[0] ?? null;
  }

  private async views(rows: ReservationRow[]): Promise<ReservationTableView[]> {
    const ids = [
      ...new Set(
        rows.map((r) => r.table_id).filter((v): v is string => v !== null),
      ),
    ];
    const codes = new Map<string, string>();

    if (ids.length > 0) {
      const tables = await this.db()('tbl_tables')
        .withSchema(APP)
        .whereIn('id', ids)
        .select<{ id: string; code: string }[]>('id', 'code');

      for (const t of tables) codes.set(t.id, t.code);
    }

    return rows.map((r) => ({
      id: r.id,
      code: r.code,
      status: r.status,
      party_size: r.party_size,
      starts_at: r.starts_at,
      ends_at: r.ends_at,
      guest_name: r.guest_name,
      guest_phone: r.guest_phone,
      notes: r.notes,
      table_id: r.table_id,
      table_code: r.table_id ? (codes.get(r.table_id) ?? null) : null,
      table_source: r.table_source,
      seated_at: r.seated_at,
    }));
  }

  private async one(id: string): Promise<ReservationTableView> {
    const row = await this.load(this.db(), id);

    return (await this.views([row]))[0];
  }

  /* ------------------------------ staff actions ------------------------------ */

  async assign(
    id: string,
    dto: AssignTableDto,
    scope: DataScope,
    userId: string,
  ): Promise<ReservationTableView> {
    const reservation = await this.load(this.db(), id);

    assertBranchInScope(scope, reservation.branch_id);

    const settings = await this.reservations.rsvSettings(reservation.branch_id);

    await this.db().transaction(async (trx) => {
      await this.lockBranch(trx, reservation.branch_id);

      const current = await this.load(trx, id);

      if (current.status !== 'booked') {
        throw new ConflictException({
          code: 'DRC_RESERVATION_NOT_EDITABLE',
          message: `The reservation is already ${current.status}.`,
        });
      }

      const table = await this.tableOf(trx, dto.table_id, current.branch_id);

      if (!table.is_active || table.status === 'blocked') {
        throw new UnprocessableEntityException({
          code: 'DRC_TABLE_UNAVAILABLE',
          message: 'The table is inactive or blocked.',
        });
      }

      if (table.seats < current.party_size && !dto.allow_undersized) {
        throw new UnprocessableEntityException({
          code: 'DRC_TABLE_TOO_SMALL',
          message: `The table seats ${table.seats} and the party is ${current.party_size}.`,
          seats: table.seats,
          party_size: current.party_size,
        });
      }

      if (
        await this.tableBusy(
          trx,
          table.id,
          current.starts_at,
          current.ends_at,
          settings.table_buffer_minutes,
          current.id,
        )
      ) {
        throw new ConflictException({
          code: 'DRC_TABLE_BUSY',
          message: 'Another booking holds this table at that time.',
        });
      }

      await trx('drc_reservations').withSchema(APP).where({ id }).update({
        table_id: table.id,
        table_source: 'staff',
        table_assigned_at: new Date(),
        table_assigned_by: userId,
      });
    });

    return this.one(id);
  }

  async release(id: string, scope: DataScope): Promise<ReservationTableView> {
    const reservation = await this.load(this.db(), id);

    assertBranchInScope(scope, reservation.branch_id);

    if (reservation.status !== 'booked') {
      throw new ConflictException({
        code: 'DRC_RESERVATION_NOT_EDITABLE',
        message: `The reservation is already ${reservation.status}.`,
      });
    }

    await this.db()('drc_reservations').withSchema(APP).where({ id }).update({
      table_id: null,
      table_source: null,
      table_assigned_at: null,
      table_assigned_by: null,
    });

    return this.one(id);
  }

  async seat(
    id: string,
    dto: SeatReservationDto,
    scope: DataScope,
    userId: string,
  ): Promise<ReservationTableView> {
    const reservation = await this.load(this.db(), id);

    assertBranchInScope(scope, reservation.branch_id);

    if (dto.table_id) {
      await this.assign(
        id,
        { table_id: dto.table_id, allow_undersized: true },
        scope,
        userId,
      );
    }

    await this.db().transaction(async (trx) => {
      await this.lockBranch(trx, reservation.branch_id);

      const current = await this.load(trx, id);

      if (current.status !== 'booked') {
        throw new ConflictException({
          code: 'DRC_RESERVATION_NOT_EDITABLE',
          message: `The reservation is already ${current.status}.`,
        });
      }

      const settings = await this.reservations.rsvSettings(current.branch_id);

      if (settings.table_binding && !current.table_id) {
        throw new UnprocessableEntityException({
          code: 'DRC_TABLE_REQUIRED',
          message: 'Assign a table before seating the party (send table_id).',
        });
      }

      if (current.table_id && !dto.force) {
        const table = await this.tableOf(
          trx,
          current.table_id,
          current.branch_id,
        );

        if (table.status === 'occupied') {
          throw new ConflictException({
            code: 'DRC_TABLE_OCCUPIED',
            message:
              'The POS shows this table as occupied. Send force=true to seat anyway, or assign another table.',
            table_code: table.code,
          });
        }
      }

      await trx('drc_reservations')
        .withSchema(APP)
        .where({ id })
        .update({ status: 'seated', seated_at: new Date() });
    });

    return this.one(id);
  }

  async noShow(id: string, scope: DataScope): Promise<ReservationTableView> {
    return this.close(id, scope, 'booked', 'no_show');
  }

  async complete(id: string, scope: DataScope): Promise<ReservationTableView> {
    return this.close(id, scope, 'seated', 'completed');
  }

  private async close(
    id: string,
    scope: DataScope,
    from: string,
    to: string,
  ): Promise<ReservationTableView> {
    const reservation = await this.load(this.db(), id);

    assertBranchInScope(scope, reservation.branch_id);

    const changed = await this.db()('drc_reservations')
      .withSchema(APP)
      .where({ id, status: from })
      .update({ status: to, closed_at: new Date() });

    if (changed === 0) {
      throw new ConflictException({
        code: 'DRC_RESERVATION_NOT_EDITABLE',
        message: `Only a ${from} reservation can become ${to}; this one is ${reservation.status}.`,
      });
    }

    return this.one(id);
  }

  /* gives a table to the open bookings that only hold seats (older bookings, or bookings made while the switch was off) */
  async autoAssign(
    dto: AutoAssignDto,
    scope: DataScope,
    userId: string,
  ): Promise<AutoAssignResult> {
    assertBranchInScope(scope, dto.branch_id);

    const settings = await this.reservations.rsvSettings(dto.branch_id);
    const result: AutoAssignResult = { assigned: 0, still_unassigned: [] };

    await this.db().transaction(async (trx) => {
      await this.lockBranch(trx, dto.branch_id);

      const open = await trx('drc_reservations')
        .withSchema(APP)
        .where({ branch_id: dto.branch_id, status: 'booked' })
        .whereNull('table_id')
        .where('ends_at', '>', new Date())
        .orderBy('starts_at', 'asc')
        .select<ReservationRow[]>('*');

      for (const row of open) {
        const table = await this.pickTable(
          trx,
          row.branch_id,
          row.party_size,
          row.starts_at,
          row.ends_at,
          settings.table_buffer_minutes,
          row.id,
        );

        if (!table) {
          result.still_unassigned.push({
            reservation_id: row.id,
            code: row.code,
            party_size: row.party_size,
            starts_at: row.starts_at,
          });
          continue;
        }

        await trx('drc_reservations')
          .withSchema(APP)
          .where({ id: row.id })
          .update({
            table_id: table.id,
            table_source: 'auto',
            table_assigned_at: new Date(),
            table_assigned_by: userId,
          });
        result.assigned += 1;
      }
    });

    return result;
  }

  /* ------------------------------ floor ------------------------------ */

  async floor(query: FloorQueryDto, scope: DataScope): Promise<FloorView> {
    assertBranchInScope(scope, query.branch_id);

    const at = query.at ? new Date(query.at) : new Date();
    const horizon = query.horizon_minutes ?? 120;
    const until = new Date(at.getTime() + horizon * 60_000);
    const tables = await this.db()('tbl_tables as t')
      .withSchema(APP)
      .leftJoin('tbl_sections as s', 's.id', 't.section_id')
      .where({ 't.branch_id': query.branch_id, 't.is_active': true })
      .orderBy('t.code', 'asc')
      .select<TableRow[]>(
        't.id',
        't.branch_id',
        't.code',
        't.seats',
        't.status',
        't.is_active',
        's.name as section_name',
      );
    const open = await this.db()('drc_reservations')
      .withSchema(APP)
      .where({ branch_id: query.branch_id })
      .whereIn('status', ['booked', 'seated'])
      .where('ends_at', '>', at)
      .where('starts_at', '<', until)
      .orderBy('starts_at', 'asc')
      .select<ReservationRow[]>('*');
    const views = await this.views(open);
    const byTable = new Map<string, ReservationTableView[]>();
    const unassigned: ReservationTableView[] = [];

    for (const view of views) {
      if (!view.table_id) {
        if (view.status === 'booked') unassigned.push(view);
        continue;
      }

      const list = byTable.get(view.table_id) ?? [];

      list.push(view);
      byTable.set(view.table_id, list);
    }

    return {
      branch_id: query.branch_id,
      at: at.toISOString(),
      horizon_minutes: horizon,
      unassigned,
      tables: tables.map((t) => {
        const list = byTable.get(t.id) ?? [];
        const seated = list.find((r) => r.status === 'seated');
        const now = list.find(
          (r) =>
            r.status === 'booked' &&
            new Date(r.starts_at).getTime() <= at.getTime(),
        );
        const soon = list.find((r) => r.status === 'booked');
        const pick = seated ?? now ?? soon ?? null;
        let state: FloorTable['state'] = 'free';

        if (seated) state = 'seated';
        else if (now) state = 'reserved_now';
        else if (soon) state = 'reserved_soon';

        return {
          table_id: t.id,
          code: t.code,
          seats: t.seats,
          section: t.section_name,
          table_status: t.status,
          state,
          reservation: pick,
        };
      }),
    };
  }

  /* the reservation (booked / seated) that holds a table around a moment: for the POS to warn before opening a dine-in order */
  async holdAround(
    tableId: string,
    at: Date,
    minutesAhead: number,
  ): Promise<ReservationTableView | null> {
    const until = new Date(at.getTime() + minutesAhead * 60_000);
    const row = await this.db()('drc_reservations')
      .withSchema(APP)
      .where({ table_id: tableId })
      .whereIn('status', ['booked', 'seated'])
      .where('ends_at', '>', at)
      .where('starts_at', '<', until)
      .orderBy('starts_at', 'asc')
      .select<ReservationRow[]>('*')
      .first();

    return row ? (await this.views([row]))[0] : null;
  }
}
