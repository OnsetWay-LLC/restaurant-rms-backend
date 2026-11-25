import { Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import type { DataScope } from '../../auth/authorization/data-scope';
import { DatabaseService } from '../../database/database.service';

import type { RescheduleSlotDto } from './dto/planning.dto';
import { PlansService } from './plans.service';
import type { PlanRow } from './plans.service';
import {
  APP,
  assertBranchInScope,
  conflict,
  d,
  loadSettings,
  notFound,
  q,
  q1,
} from './planning.util';
import type { Db } from './planning.util';

export interface SlotOut {
  id: string;
  line_id: string;
  recipe_name: string;
  plan_date: string;
  station_id: string | null;
  station_name: string | null;
  shift_template_id: string | null;
  shift_name: string | null;
  planned_qty: string;
  batches: number;
  minutes: string;
  overridden: boolean;
}

export interface LoadEntry {
  plan_date: string;
  station_id: string | null;
  station_name: string | null;
  shift_template_id: string | null;
  shift_name: string | null;
  load_minutes: string;
  capacity_minutes: number | null;
  util_pct: string | null;
  status: 'ok' | 'warning' | 'overloaded' | 'no_capacity_defined';
  alternatives: {
    station_id: string;
    station_name: string;
    free_minutes: string;
  }[];
}

export interface PrepSheetOut {
  id: string;
  plan_id: string;
  plan_date: string;
  station_id: string | null;
  station_name: string | null;
  shift_template_id: string | null;
  shift_name: string | null;
  status: string;
  revision: number;
  changed_after_issue: boolean;
  issued_at: Date | null;
  items: {
    slot_id: string;
    recipe_id: string;
    recipe_name: string;
    planned_qty: string;
    batches: number;
    minutes: string;
  }[];
}

interface SlotCalcRow {
  line_id: string;
  plan_date: string;
  planned_qty: string;
  l_station: string | null;
  l_shift: string | null;
  rp_station: string | null;
  minutes_per_batch: string | null;
  rp_batch: string | null;
  yield_qty: string | null;
}

interface CapacityRow {
  station_id: string;
  shift_template_id: string | null;
  capacity_minutes: number;
}

const ZERO_UUID = '00000000-0000-0000-0000-000000000000';

function groupKey(
  date: string,
  station: string | null,
  shift: string | null,
): string {
  return `${date}|${station ?? ZERO_UUID}|${shift ?? ZERO_UUID}`;
}

/*
 * FR-PPL-010 / 011 / 012 — scheduling of the frozen plan on stations and
 * shifts against capacity (BR-PPL-08: an overload needs an explicit
 * confirmation), bottleneck detection and prep sheets.
 */
@Injectable()
export class SchedulingService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly plans: PlansService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  private async frozenPlan(planId: string, scope: DataScope): Promise<PlanRow> {
    const plan = await this.plans.loadPlan(this.db(), planId);

    assertBranchInScope(scope, plan.branch_id);

    if (plan.status !== 'frozen') {
      throw conflict('PLAN_NOT_FROZEN', 'The plan must be frozen first.');
    }

    return plan;
  }

  private capacities(db: Db, branchId: string): Promise<CapacityRow[]> {
    return q<CapacityRow>(
      db,
      `SELECT station_id, shift_template_id, capacity_minutes
         FROM ${APP}.ppl_station_capacity WHERE branch_id = ?`,
      [branchId],
    );
  }

  private capacityOf(
    caps: CapacityRow[],
    station: string | null,
    shift: string | null,
  ): number | null {
    if (!station) return null;

    const exact = caps.find(
      (c) => c.station_id === station && c.shift_template_id === shift,
    );
    const fallback = caps.find(
      (c) => c.station_id === station && c.shift_template_id === null,
    );

    return exact?.capacity_minutes ?? fallback?.capacity_minutes ?? null;
  }

  /* ------------------------------ schedule -------------------------- */

  async schedule(
    planId: string,
    confirmOverload: boolean,
    scope: DataScope,
  ): Promise<SlotOut[]> {
    const plan = await this.frozenPlan(planId, scope);
    const rows = await q<SlotCalcRow>(
      this.db(),
      `SELECT l.id AS line_id, l.plan_date::text, l.planned_qty::text, l.station_id AS l_station,
              l.shift_template_id AS l_shift, rp.station_id AS rp_station,
              rp.minutes_per_batch::text, rp.batch_size::text AS rp_batch,
              s.snapshot_payload->>'yield_qty' AS yield_qty
         FROM ${APP}.ppl_production_plan_lines l
         LEFT JOIN ${APP}.ppl_recipe_params rp ON rp.recipe_id = l.recipe_id
         LEFT JOIN ${APP}.ppl_recipe_snapshots s ON s.plan_id = l.plan_id AND s.recipe_id = l.recipe_id
        WHERE l.plan_id = ? AND l.planned_qty > 0`,
      [planId],
    );
    const caps = await this.capacities(this.db(), plan.branch_id);

    const slots = rows.map((row) => {
      const station = row.l_station ?? row.rp_station;
      const batchSize = d(row.rp_batch ?? row.yield_qty ?? 1);
      const batches = batchSize.lte(0)
        ? 1
        : Math.max(1, d(row.planned_qty).div(batchSize).ceil().toNumber());
      const minutes = d(row.minutes_per_batch ?? 0).mul(batches);

      return {
        line_id: row.line_id,
        plan_date: row.plan_date,
        station,
        shift: row.l_shift,
        batches,
        minutes,
      };
    });

    const loads = new Map<string, Decimal>();

    for (const slot of slots) {
      const key = groupKey(slot.plan_date, slot.station, slot.shift);

      loads.set(key, (loads.get(key) ?? new Decimal(0)).plus(slot.minutes));
    }

    const overloads: Record<string, unknown>[] = [];
    const overKeys = new Set<string>();

    for (const slot of slots) {
      const key = groupKey(slot.plan_date, slot.station, slot.shift);
      const cap = this.capacityOf(caps, slot.station, slot.shift);
      const load = loads.get(key) ?? new Decimal(0);

      if (cap !== null && load.gt(cap) && !overKeys.has(key)) {
        overKeys.add(key);
        overloads.push({
          plan_date: slot.plan_date,
          station_id: slot.station,
          shift_template_id: slot.shift,
          load_minutes: load.toFixed(2),
          capacity_minutes: cap,
        });
      }
    }

    if (overloads.length > 0 && !confirmOverload) {
      throw conflict(
        'CAPACITY_EXCEEDED',
        'The schedule exceeds the capacity of a station/shift. Send confirm_overload=true to accept it.',
        { overloads },
      );
    }

    await this.db().transaction(async (trx) => {
      for (const slot of slots) {
        const over = overKeys.has(
          groupKey(slot.plan_date, slot.station, slot.shift),
        );

        await trx.raw(
          `INSERT INTO ${APP}.ppl_schedule_slots
             (plan_id, line_id, plan_date, station_id, shift_template_id, batches, minutes, overridden)
           VALUES (?, ?, ?::date, ?, ?, ?, ?, ?)
           ON CONFLICT (line_id) DO UPDATE SET
             plan_date = EXCLUDED.plan_date, station_id = EXCLUDED.station_id,
             shift_template_id = EXCLUDED.shift_template_id, batches = EXCLUDED.batches,
             minutes = EXCLUDED.minutes, overridden = EXCLUDED.overridden, updated_at = now()`,
          [
            planId,
            slot.line_id,
            slot.plan_date,
            slot.station,
            slot.shift,
            slot.batches,
            slot.minutes.toFixed(2),
            over,
          ],
        );
      }

      /* an issued sheet whose content may have changed is flagged */
      await trx.raw(
        `UPDATE ${APP}.ppl_prep_sheets SET revision = revision + 1, changed_after_issue = true
          WHERE plan_id = ? AND status = 'issued'`,
        [planId],
      );
    });

    return this.slots(planId, scope);
  }

  slots(
    planId: string,
    scope: DataScope,
    date?: string,
    stationId?: string,
  ): Promise<SlotOut[]> {
    return this.plans.loadPlan(this.db(), planId).then((plan) => {
      assertBranchInScope(scope, plan.branch_id);

      return q<SlotOut>(
        this.db(),
        `SELECT s.id, s.line_id, r.name AS recipe_name, s.plan_date::text, s.station_id,
                st.name AS station_name, s.shift_template_id, t.name AS shift_name,
                l.planned_qty::text, s.batches, s.minutes::text, s.overridden
           FROM ${APP}.ppl_schedule_slots s
           JOIN ${APP}.ppl_production_plan_lines l ON l.id = s.line_id
           JOIN ${APP}.rcp_recipes r ON r.id = l.recipe_id
           LEFT JOIN ${APP}.kds_stations st ON st.id = s.station_id
           LEFT JOIN ${APP}.att_shift_templates t ON t.id = s.shift_template_id
          WHERE s.plan_id = ? AND (?::date IS NULL OR s.plan_date = ?::date)
            AND (?::uuid IS NULL OR s.station_id = ?::uuid)
          ORDER BY s.plan_date, st.name NULLS LAST, r.name`,
        [
          planId,
          date ?? null,
          date ?? null,
          stationId ?? null,
          stationId ?? null,
        ],
      );
    });
  }

  /* ------------------------------ bottlenecks ----------------------- */

  async bottlenecks(
    planId: string,
    scope: DataScope,
    date?: string,
  ): Promise<LoadEntry[]> {
    const plan = await this.plans.loadPlan(this.db(), planId);

    assertBranchInScope(scope, plan.branch_id);

    const settings = await loadSettings(this.db());
    const caps = await this.capacities(this.db(), plan.branch_id);
    const names = await q<{ id: string; name: string }>(
      this.db(),
      `SELECT id, name FROM ${APP}.kds_stations WHERE branch_id = ?`,
      [plan.branch_id],
    );
    const shiftNames = await q<{ id: string; name: string }>(
      this.db(),
      `SELECT id, name FROM ${APP}.att_shift_templates WHERE branch_id = ?`,
      [plan.branch_id],
    );
    const groups = await q<{
      plan_date: string;
      station_id: string | null;
      shift_template_id: string | null;
      load: string;
    }>(
      this.db(),
      `SELECT plan_date::text, station_id, shift_template_id, sum(minutes)::text AS load
         FROM ${APP}.ppl_schedule_slots
        WHERE plan_id = ? AND (?::date IS NULL OR plan_date = ?::date)
        GROUP BY plan_date, station_id, shift_template_id
        ORDER BY plan_date`,
      [planId, date ?? null, date ?? null],
    );
    const nameOf = (id: string | null): string | null =>
      names.find((n) => n.id === id)?.name ?? null;

    return groups.map((group) => {
      const cap = this.capacityOf(
        caps,
        group.station_id,
        group.shift_template_id,
      );
      const load = d(group.load);
      const util = cap ? load.div(cap).mul(100) : null;
      let status: LoadEntry['status'] = 'no_capacity_defined';

      if (cap !== null && util) {
        status = util.gt(100)
          ? 'overloaded'
          : util.gte(settings.capacity_alert_pct)
            ? 'warning'
            : 'ok';
      }

      const alternatives: LoadEntry['alternatives'] = [];

      if (status === 'overloaded' || status === 'warning') {
        for (const other of names) {
          if (other.id === group.station_id) continue;

          const otherCap = this.capacityOf(
            caps,
            other.id,
            group.shift_template_id,
          );

          if (otherCap === null) continue;

          const otherLoad = groups
            .filter(
              (g) =>
                g.station_id === other.id &&
                g.plan_date === group.plan_date &&
                g.shift_template_id === group.shift_template_id,
            )
            .reduce((sum, g) => sum.plus(g.load), new Decimal(0));
          const free = new Decimal(otherCap).minus(otherLoad);

          if (free.gt(0)) {
            alternatives.push({
              station_id: other.id,
              station_name: other.name,
              free_minutes: free.toFixed(2),
            });
          }
        }
      }

      return {
        plan_date: group.plan_date,
        station_id: group.station_id,
        station_name: nameOf(group.station_id),
        shift_template_id: group.shift_template_id,
        shift_name:
          shiftNames.find((s) => s.id === group.shift_template_id)?.name ??
          null,
        load_minutes: load.toFixed(2),
        capacity_minutes: cap,
        util_pct: util ? util.toFixed(2) : null,
        status,
        alternatives,
      };
    });
  }

  /* ------------------------------ reschedule ------------------------ */

  async reschedule(
    planId: string,
    slotId: string,
    dto: RescheduleSlotDto,
    scope: DataScope,
  ): Promise<SlotOut[]> {
    const plan = await this.frozenPlan(planId, scope);
    const slot = await q1<{
      id: string;
      plan_date: string;
      station_id: string | null;
      shift_template_id: string | null;
      minutes: string;
    }>(
      this.db(),
      `SELECT id, plan_date::text, station_id, shift_template_id, minutes::text
         FROM ${APP}.ppl_schedule_slots WHERE id = ? AND plan_id = ?`,
      [slotId, planId],
    );

    if (!slot) throw notFound('SLOT_NOT_FOUND', 'Schedule slot was not found.');

    const station =
      dto.station_id !== undefined ? dto.station_id : slot.station_id;
    const shift =
      dto.shift_template_id !== undefined
        ? dto.shift_template_id
        : slot.shift_template_id;
    const caps = await this.capacities(this.db(), plan.branch_id);
    const cap = this.capacityOf(caps, station, shift);
    const other = await q1<{ load: string | null }>(
      this.db(),
      `SELECT sum(minutes)::text AS load FROM ${APP}.ppl_schedule_slots
        WHERE plan_id = ? AND plan_date = ?::date AND id <> ?
          AND station_id IS NOT DISTINCT FROM ? AND shift_template_id IS NOT DISTINCT FROM ?`,
      [planId, slot.plan_date, slotId, station, shift],
    );
    const load = d(other?.load ?? 0).plus(slot.minutes);
    const over = cap !== null && load.gt(cap);

    if (over && !dto.confirm_overload) {
      throw conflict(
        'CAPACITY_EXCEEDED',
        'The destination exceeds its capacity.',
        {
          load_minutes: load.toFixed(2),
          capacity_minutes: cap,
        },
      );
    }

    await this.db().transaction(async (trx) => {
      await trx.raw(
        `UPDATE ${APP}.ppl_schedule_slots
            SET station_id = ?, shift_template_id = ?, overridden = ?, updated_at = now()
          WHERE id = ?`,
        [station, shift, over, slotId],
      );
      /* the old and the new prep sheet are updated and flagged (FR-PPL-012) */
      await trx.raw(
        `UPDATE ${APP}.ppl_prep_sheets SET revision = revision + 1, changed_after_issue = true
          WHERE plan_id = ? AND plan_date = ?::date AND status = 'issued'
            AND ((station_id IS NOT DISTINCT FROM ? AND shift_template_id IS NOT DISTINCT FROM ?)
              OR (station_id IS NOT DISTINCT FROM ? AND shift_template_id IS NOT DISTINCT FROM ?))`,
        [
          planId,
          slot.plan_date,
          slot.station_id,
          slot.shift_template_id,
          station,
          shift,
        ],
      );
    });

    return this.slots(planId, scope);
  }

  /* ------------------------------ prep sheets ----------------------- */

  async generateSheets(
    planId: string,
    scope: DataScope,
  ): Promise<PrepSheetOut[]> {
    await this.frozenPlan(planId, scope);
    await this.db().raw(
      `INSERT INTO ${APP}.ppl_prep_sheets (plan_id, plan_date, station_id, shift_template_id)
       SELECT DISTINCT plan_id, plan_date, station_id, shift_template_id
         FROM ${APP}.ppl_schedule_slots WHERE plan_id = ?
       ON CONFLICT DO NOTHING`,
      [planId],
    );

    return this.sheets(planId, scope);
  }

  async sheets(
    planId: string,
    scope: DataScope,
    date?: string,
    stationId?: string,
  ): Promise<PrepSheetOut[]> {
    const plan = await this.plans.loadPlan(this.db(), planId);

    assertBranchInScope(scope, plan.branch_id);

    const sheets = await q<Omit<PrepSheetOut, 'items'>>(
      this.db(),
      `SELECT p.id, p.plan_id, p.plan_date::text, p.station_id, st.name AS station_name,
              p.shift_template_id, t.name AS shift_name, p.status, p.revision,
              p.changed_after_issue, p.issued_at
         FROM ${APP}.ppl_prep_sheets p
         LEFT JOIN ${APP}.kds_stations st ON st.id = p.station_id
         LEFT JOIN ${APP}.att_shift_templates t ON t.id = p.shift_template_id
        WHERE p.plan_id = ? AND (?::date IS NULL OR p.plan_date = ?::date)
          AND (?::uuid IS NULL OR p.station_id = ?::uuid)
        ORDER BY p.plan_date, st.name NULLS LAST`,
      [
        planId,
        date ?? null,
        date ?? null,
        stationId ?? null,
        stationId ?? null,
      ],
    );
    const result: PrepSheetOut[] = [];

    for (const sheet of sheets) {
      const items = await q<PrepSheetOut['items'][number]>(
        this.db(),
        `SELECT s.id AS slot_id, l.recipe_id, r.name AS recipe_name, l.planned_qty::text,
                s.batches, s.minutes::text
           FROM ${APP}.ppl_schedule_slots s
           JOIN ${APP}.ppl_production_plan_lines l ON l.id = s.line_id
           JOIN ${APP}.rcp_recipes r ON r.id = l.recipe_id
          WHERE s.plan_id = ? AND s.plan_date = ?::date
            AND s.station_id IS NOT DISTINCT FROM ? AND s.shift_template_id IS NOT DISTINCT FROM ?
          ORDER BY r.name`,
        [planId, sheet.plan_date, sheet.station_id, sheet.shift_template_id],
      );

      result.push({ ...sheet, items });
    }

    return result;
  }

  async issueSheet(
    planId: string,
    sheetId: string,
    scope: DataScope,
    user: AuthenticatedUserContext,
  ): Promise<PrepSheetOut[]> {
    await this.frozenPlan(planId, scope);

    const updated = await this.db().raw<{ rowCount: number }>(
      `UPDATE ${APP}.ppl_prep_sheets
          SET status = 'issued', issued_at = now(), issued_by = ?, changed_after_issue = false
        WHERE id = ? AND plan_id = ?`,
      [user.user.id, sheetId, planId],
    );

    if (updated.rowCount === 0) {
      throw notFound('SHEET_NOT_FOUND', 'Prep sheet was not found.');
    }

    return this.sheets(planId, scope);
  }
}
