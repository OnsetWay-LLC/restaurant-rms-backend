import {
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import { assertBranchInScope } from '../../auth/authorization/data-scope';
import type { DataScope } from '../../auth/authorization/data-scope';
import { DatabaseService } from '../../database/database.service';

import type {
  KdsRushDto,
  UpdateKdsSettingsDto,
  UpdateStationSettingsDto,
} from './dto/kds.dto';
import { APP } from './kds.types';
import type {
  EventInput,
  KdsSettingsRow,
  StationSettingsRow,
  Thresholds,
} from './kds.types';

export const DEFAULT_SETTINGS = {
  default_target_prep_seconds: 600,
  warn_pct: 70,
  critical_pct: 100,
  rush_threshold: 12,
  rush_exit_pct: 70,
  recall_window_seconds: 60,
  course_auto_hold: true,
  auto_fire_delay_seconds: 0,
};

export interface StationLoad {
  station_id: string | null;
  station_code: string | null;
  station_name: string | null;
  active_tickets: number;
  overdue_tickets: number;
  oldest_elapsed_seconds: number;
  rush_threshold: number;
  load_ratio: number;
  rush_mode: boolean;
  rush_manual: boolean;
}

export interface RebalanceSuggestion {
  from_station_id: string | null;
  to_station_id: string | null;
  message: string;
}

type Db = Knex | Knex.Transaction;

@Injectable()
export class KdsSettingsService {
  constructor(private readonly databaseService: DatabaseService) {}

  private db() {
    return this.databaseService.getConnection();
  }

  async branchSettings(branchId: string, conn?: Db): Promise<KdsSettingsRow> {
    const row = await (conn ?? this.db())('kds_settings')
      .withSchema(APP)
      .where({ branch_id: branchId })
      .select<KdsSettingsRow[]>('*')
      .first();

    return (
      row ?? {
        branch_id: branchId,
        ...DEFAULT_SETTINGS,
        updated_by: null,
        updated_at: new Date(0),
      }
    );
  }

  async getSettings(branchId: string, scope: DataScope) {
    assertBranchInScope(scope, branchId);

    return this.branchSettings(branchId);
  }

  async updateSettings(
    dto: UpdateKdsSettingsDto,
    userId: string,
    scope: DataScope,
  ) {
    assertBranchInScope(scope, dto.branch_id);

    const current = await this.branchSettings(dto.branch_id);
    const next = {
      default_target_prep_seconds:
        dto.default_target_prep_seconds ?? current.default_target_prep_seconds,
      warn_pct: dto.warn_pct ?? current.warn_pct,
      critical_pct: dto.critical_pct ?? current.critical_pct,
      rush_threshold: dto.rush_threshold ?? current.rush_threshold,
      rush_exit_pct: dto.rush_exit_pct ?? current.rush_exit_pct,
      recall_window_seconds:
        dto.recall_window_seconds ?? current.recall_window_seconds,
      course_auto_hold: dto.course_auto_hold ?? current.course_auto_hold,
      auto_fire_delay_seconds:
        dto.auto_fire_delay_seconds ?? current.auto_fire_delay_seconds,
    };

    if (next.warn_pct >= next.critical_pct) {
      throw new UnprocessableEntityException({
        code: 'KDS_THRESHOLDS_INVALID',
        message: 'warn_pct must be lower than critical_pct.',
      });
    }

    await this.db()('kds_settings')
      .withSchema(APP)
      .insert({
        branch_id: dto.branch_id,
        ...next,
        updated_by: userId,
        updated_at: new Date(),
      })
      .onConflict('branch_id')
      .merge({ ...next, updated_by: userId, updated_at: new Date() });

    return this.branchSettings(dto.branch_id);
  }

  /* ---------- stations ---------- */

  async stationSettings(
    stationId: string,
    conn?: Db,
  ): Promise<StationSettingsRow | undefined> {
    return (conn ?? this.db())('kds_station_settings')
      .withSchema(APP)
      .where({ station_id: stationId })
      .select<StationSettingsRow[]>('*')
      .first();
  }

  thresholds(
    branch: KdsSettingsRow,
    station: StationSettingsRow | undefined,
  ): Thresholds {
    return {
      target:
        station?.target_prep_seconds ?? branch.default_target_prep_seconds,
      warnPct: station?.warn_pct ?? branch.warn_pct,
      criticalPct: station?.critical_pct ?? branch.critical_pct,
    };
  }

  async listStationSettings(branchId: string, scope: DataScope) {
    assertBranchInScope(scope, branchId);

    const branch = await this.branchSettings(branchId);
    const stations = await this.db()('kds_stations as s')
      .withSchema(APP)
      .leftJoin('kds_station_settings as c', 'c.station_id', 's.id')
      .where({ 's.branch_id': branchId })
      .orderBy('s.code')
      .select<
        ({
          id: string;
          code: string;
          name: string;
          is_active: boolean;
        } & Partial<StationSettingsRow>)[]
      >(
        's.id',
        's.code',
        's.name',
        's.is_active',
        'c.target_prep_seconds',
        'c.warn_pct',
        'c.critical_pct',
        'c.rush_threshold',
        'c.rush_manual',
        'c.rush_active',
        'c.printer_id',
        'c.fallback_printer_id',
      );

    return {
      branch,
      items: stations.map((s) => ({
        ...s,
        effective: {
          target_prep_seconds:
            s.target_prep_seconds ?? branch.default_target_prep_seconds,
          warn_pct: s.warn_pct ?? branch.warn_pct,
          critical_pct: s.critical_pct ?? branch.critical_pct,
          rush_threshold: s.rush_threshold ?? branch.rush_threshold,
        },
      })),
    };
  }

  private async stationOrFail(stationId: string, scope: DataScope) {
    const station = await this.db()('kds_stations')
      .withSchema(APP)
      .where({ id: stationId })
      .select<{ id: string; branch_id: string }[]>('id', 'branch_id')
      .first();

    if (!station) {
      throw new NotFoundException({
        code: 'KDS_STATION_NOT_FOUND',
        message: 'Station was not found.',
      });
    }

    assertBranchInScope(scope, station.branch_id);

    return station;
  }

  private async assertPrinter(
    printerId: string | null | undefined,
    branchId: string,
  ): Promise<void> {
    if (!printerId) return;

    const printer = await this.db()('kds_printers')
      .withSchema(APP)
      .where({ id: printerId, branch_id: branchId })
      .select<{ id: string }[]>('id')
      .first();

    if (!printer) {
      throw new UnprocessableEntityException({
        code: 'KDS_PRINTER_INVALID',
        message: 'The printer does not belong to this branch.',
      });
    }
  }

  async updateStationSettings(
    stationId: string,
    dto: UpdateStationSettingsDto,
    userId: string,
    scope: DataScope,
  ) {
    const station = await this.stationOrFail(stationId, scope);

    await this.assertPrinter(dto.printer_id, station.branch_id);
    await this.assertPrinter(dto.fallback_printer_id, station.branch_id);

    const current = await this.stationSettings(stationId);
    const patch: Record<string, unknown> = {
      updated_by: userId,
      updated_at: new Date(),
    };
    const keys = [
      'target_prep_seconds',
      'warn_pct',
      'critical_pct',
      'rush_threshold',
      'printer_id',
      'fallback_printer_id',
    ] as const;

    for (const key of keys) {
      if (dto[key] !== undefined) patch[key] = dto[key];
    }

    const printer = (patch.printer_id ?? current?.printer_id) as
      string | null | undefined;
    const fallback = (patch.fallback_printer_id ??
      current?.fallback_printer_id) as string | null | undefined;

    if (printer && fallback && printer === fallback) {
      throw new UnprocessableEntityException({
        code: 'KDS_PRINTER_SAME',
        message: 'The fallback printer must differ from the primary printer.',
      });
    }

    const warn = (patch.warn_pct ?? current?.warn_pct) as
      number | null | undefined;
    const critical = (patch.critical_pct ?? current?.critical_pct) as
      number | null | undefined;

    if (warn && critical && warn >= critical) {
      throw new UnprocessableEntityException({
        code: 'KDS_THRESHOLDS_INVALID',
        message: 'warn_pct must be lower than critical_pct.',
      });
    }

    await this.db()('kds_station_settings')
      .withSchema(APP)
      .insert({ station_id: stationId, branch_id: station.branch_id, ...patch })
      .onConflict('station_id')
      .merge(patch);

    return this.stationSettings(stationId);
  }

  /* manual rush (head chef): stays on until switched off, whatever the ticket count */
  async setManualRush(
    stationId: string,
    dto: KdsRushDto,
    userId: string,
    scope: DataScope,
  ) {
    const station = await this.stationOrFail(stationId, scope);
    const patch = {
      rush_manual: dto.active,
      updated_by: userId,
      updated_at: new Date(),
    };

    await this.db().transaction(async (trx) => {
      await trx('kds_station_settings')
        .withSchema(APP)
        .insert({
          station_id: stationId,
          branch_id: station.branch_id,
          ...patch,
        })
        .onConflict('station_id')
        .merge(patch);
      await this.logEvent(trx, {
        branchId: station.branch_id,
        orderId: null,
        ticketId: null,
        itemId: null,
        stationId,
        type: dto.active ? 'rush_manual_on' : 'rush_manual_off',
        actor: userId,
      });
    });

    return this.stationSettings(stationId);
  }

  async logEvent(trx: Db, e: EventInput): Promise<boolean> {
    const rows = await trx('kds_bump_events')
      .withSchema(APP)
      .insert({
        branch_id: e.branchId,
        order_id: e.orderId,
        ticket_id: e.ticketId,
        item_id: e.itemId,
        station_id: e.stationId,
        event_type: e.type,
        from_status: e.from ?? null,
        to_status: e.to ?? null,
        actor_user_id: e.actor,
        client_generated_id: e.clientId ?? null,
        payload: e.payload ? JSON.stringify(e.payload) : null,
      })
      .onConflict()
      .ignore()
      .returning<{ id: string }[]>('id');

    return rows.length > 0;
  }

  /* ---------- load + rush ---------- */

  private async activeTickets(branchId: string) {
    return this.db()('kds_tickets')
      .withSchema(APP)
      .where({ branch_id: branchId })
      .whereNull('closed_at')
      .whereNotNull('fired_at')
      .select<
        {
          station_id: string | null;
          fired_at: Date;
          target_prep_seconds: number;
        }[]
      >('station_id', 'fired_at', 'target_prep_seconds');
  }

  /*
   * BR-KDS-06: a station goes into rush mode when its active tickets reach the
   * threshold (default 12) and leaves it under rush_exit_pct (70%) of it
   * (12 -> leaves under 9). A manual rush stays on until switched off.
   */
  async evaluateRush(branchId: string): Promise<void> {
    const branch = await this.branchSettings(branchId);
    const active = await this.activeTickets(branchId);
    const stations = await this.db()('kds_stations as s')
      .withSchema(APP)
      .leftJoin('kds_station_settings as c', 'c.station_id', 's.id')
      .where({ 's.branch_id': branchId, 's.is_active': true })
      .select<
        {
          id: string;
          rush_threshold: number | null;
          rush_active: boolean | null;
        }[]
      >('s.id', 'c.rush_threshold', 'c.rush_active');

    for (const station of stations) {
      const count = active.filter((t) => t.station_id === station.id).length;
      const threshold = station.rush_threshold ?? branch.rush_threshold;
      const exitBelow = Math.ceil((threshold * branch.rush_exit_pct) / 100);
      const was = station.rush_active === true;
      const now = was ? count >= exitBelow : count >= threshold;

      if (now === was) continue;

      await this.db().transaction(async (trx) => {
        await trx('kds_station_settings')
          .withSchema(APP)
          .insert({
            station_id: station.id,
            branch_id: branchId,
            rush_active: now,
            rush_since: now ? new Date() : null,
          })
          .onConflict('station_id')
          .merge({ rush_active: now, rush_since: now ? new Date() : null });
        await this.logEvent(trx, {
          branchId,
          orderId: null,
          ticketId: null,
          itemId: null,
          stationId: station.id,
          type: now ? 'rush_on' : 'rush_off',
          actor: null,
          payload: { active_tickets: count, threshold },
        });
      });
    }
  }

  /* FR-KDS-006: live station load for the head chef; the move itself is a human decision */
  async overview(branchId: string, scope: DataScope) {
    assertBranchInScope(scope, branchId);

    const branch = await this.branchSettings(branchId);
    const active = await this.activeTickets(branchId);
    const stations = await this.db()('kds_stations as s')
      .withSchema(APP)
      .leftJoin('kds_station_settings as c', 'c.station_id', 's.id')
      .where({ 's.branch_id': branchId, 's.is_active': true })
      .select<
        {
          id: string;
          code: string;
          name: string;
          rush_threshold: number | null;
          rush_active: boolean | null;
          rush_manual: boolean | null;
          target_prep_seconds: number | null;
        }[]
      >(
        's.id',
        's.code',
        's.name',
        'c.rush_threshold',
        'c.rush_active',
        'c.rush_manual',
        'c.target_prep_seconds',
      );
    const nowMs = Date.now();
    const rows: StationLoad[] = stations.map((s) => {
      const mine = active.filter((t) => t.station_id === s.id);
      const threshold = s.rush_threshold ?? branch.rush_threshold;
      const elapsed = mine.map((t) =>
        Math.max(0, Math.floor((nowMs - t.fired_at.getTime()) / 1000)),
      );

      return {
        station_id: s.id,
        station_code: s.code,
        station_name: s.name,
        active_tickets: mine.length,
        overdue_tickets: mine.filter(
          (t, i) => elapsed[i] > t.target_prep_seconds,
        ).length,
        oldest_elapsed_seconds: elapsed.length ? Math.max(...elapsed) : 0,
        rush_threshold: threshold,
        load_ratio: Math.round((mine.length / threshold) * 100) / 100,
        rush_mode: s.rush_active === true || s.rush_manual === true,
        rush_manual: s.rush_manual === true,
      };
    });
    const unrouted = active.filter((t) => t.station_id === null).length;

    if (unrouted > 0) {
      rows.push({
        station_id: null,
        station_code: null,
        station_name: null,
        active_tickets: unrouted,
        overdue_tickets: 0,
        oldest_elapsed_seconds: 0,
        rush_threshold: branch.rush_threshold,
        load_ratio: Math.round((unrouted / branch.rush_threshold) * 100) / 100,
        rush_mode: false,
        rush_manual: false,
      });
    }

    /* busiest first so the head chef sees the pressure at the top */
    rows.sort((a, b) => b.load_ratio - a.load_ratio);

    const calm = rows
      .filter((r) => r.station_id !== null && r.load_ratio < 0.5)
      .sort((a, b) => a.load_ratio - b.load_ratio);
    const suggestions: RebalanceSuggestion[] = rows
      .filter((r) => r.load_ratio >= 1)
      .map((r) => ({
        from_station_id: r.station_id,
        to_station_id: calm[0]?.station_id ?? null,
        message: calm[0]
          ? `${r.station_name ?? 'Unrouted'} has ${r.active_tickets} active tickets; ${calm[0].station_name ?? ''} is quiet (${calm[0].active_tickets}). Add a cook or move a ticket.`
          : `${r.station_name ?? 'Unrouted'} has ${r.active_tickets} active tickets; no quiet station to take load.`,
      }));

    return { branch_id: branchId, stations: rows, suggestions };
  }
}
