import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';

import type {
  UpdatePlanningSettingsDto,
  UpsertCapacityDto,
  UpsertItemParamsDto,
  UpsertRecipeParamsDto,
} from './dto/planning.dto';
import {
  APP,
  loadSettings,
  notFound,
  q,
  q1,
  unprocessable,
} from './planning.util';
import type { PlanningSettings } from './planning.util';

export interface ItemParamsRow {
  item_id: string;
  item_name: string | null;
  batch_size: string | null;
  shelf_life_days: number | null;
  min_order_qty: string | null;
  lead_time_days: number | null;
}

export interface RecipeParamsRow {
  recipe_id: string;
  recipe_name: string | null;
  station_id: string | null;
  minutes_per_batch: string | null;
  batch_size: string | null;
  is_plannable: boolean;
}

export interface CapacityRow {
  id: string;
  branch_id: string;
  station_id: string;
  station_name: string | null;
  shift_template_id: string | null;
  shift_name: string | null;
  capacity_minutes: number;
}

/*
 * Planning parameters: settings (CFO threshold, sensory pass score,
 * monitoring...), per-item batch / shelf life / MOQ / lead time (FR-PPL-009),
 * per-recipe station and minutes per batch, station capacity per shift
 * (FR-PPL-010).
 */
@Injectable()
export class PlanningConfigService {
  constructor(private readonly databaseService: DatabaseService) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  getSettings(): Promise<PlanningSettings> {
    return loadSettings(this.db());
  }

  async updateSettings(
    dto: UpdatePlanningSettingsDto,
    userId: string,
  ): Promise<PlanningSettings> {
    const patch: Record<string, unknown> = {};
    const entries = Object.entries(dto) as [string, unknown][];

    for (const [key, value] of entries) {
      if (value !== undefined) patch[key] = value;
    }

    if (Object.keys(patch).length > 0) {
      await this.db()('ppl_settings')
        .withSchema(APP)
        .where({ id: 1 })
        .update({ ...patch, updated_at: new Date(), updated_by: userId });
    }

    return this.getSettings();
  }

  async getCfoThreshold(): Promise<{ threshold_pct: string }> {
    const settings = await this.getSettings();

    return { threshold_pct: settings.cfo_cost_delta_threshold_pct };
  }

  async setCfoThreshold(
    thresholdPct: number,
    userId: string,
  ): Promise<{ threshold_pct: string }> {
    await this.updateSettings(
      { cfo_cost_delta_threshold_pct: thresholdPct },
      userId,
    );

    return this.getCfoThreshold();
  }

  /* ------------------------------ item params ---------------------- */

  listItemParams(): Promise<ItemParamsRow[]> {
    return q<ItemParamsRow>(
      this.db(),
      `SELECT p.item_id, i.name AS item_name, p.batch_size::text, p.shelf_life_days,
              p.min_order_qty::text, p.lead_time_days
         FROM ${APP}.ppl_item_params p
         LEFT JOIN ${APP}.inv_items i ON i.id = p.item_id
        ORDER BY i.name`,
    );
  }

  async upsertItemParams(
    itemId: string,
    dto: UpsertItemParamsDto,
    userId: string,
  ): Promise<ItemParamsRow> {
    const item = await q1<{ id: string }>(
      this.db(),
      `SELECT id FROM ${APP}.inv_items WHERE id = ?`,
      [itemId],
    );

    if (!item)
      throw notFound('ITEM_NOT_FOUND', 'Inventory item was not found.');

    await this.db().raw(
      `INSERT INTO ${APP}.ppl_item_params
         (item_id, batch_size, shelf_life_days, min_order_qty, lead_time_days, updated_by)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (item_id) DO UPDATE SET
         batch_size = EXCLUDED.batch_size, shelf_life_days = EXCLUDED.shelf_life_days,
         min_order_qty = EXCLUDED.min_order_qty, lead_time_days = EXCLUDED.lead_time_days,
         updated_at = now(), updated_by = EXCLUDED.updated_by`,
      [
        itemId,
        dto.batch_size ?? null,
        dto.shelf_life_days ?? null,
        dto.min_order_qty ?? null,
        dto.lead_time_days ?? null,
        userId,
      ],
    );

    const rows = await this.listItemParams();
    const row = rows.find((r) => r.item_id === itemId);

    return row as ItemParamsRow;
  }

  /* ------------------------------ recipe params -------------------- */

  listRecipeParams(): Promise<RecipeParamsRow[]> {
    return q<RecipeParamsRow>(
      this.db(),
      `SELECT p.recipe_id, r.name AS recipe_name, p.station_id, p.minutes_per_batch::text,
              p.batch_size::text, p.is_plannable
         FROM ${APP}.ppl_recipe_params p
         LEFT JOIN ${APP}.rcp_recipes r ON r.id = p.recipe_id
        ORDER BY r.name`,
    );
  }

  async upsertRecipeParams(
    recipeId: string,
    dto: UpsertRecipeParamsDto,
    userId: string,
  ): Promise<RecipeParamsRow> {
    const recipe = await q1<{ id: string }>(
      this.db(),
      `SELECT id FROM ${APP}.rcp_recipes WHERE id = ?`,
      [recipeId],
    );

    if (!recipe) throw notFound('RECIPE_NOT_FOUND', 'Recipe was not found.');

    if (dto.station_id) {
      const station = await q1<{ id: string }>(
        this.db(),
        `SELECT id FROM ${APP}.kds_stations WHERE id = ? AND is_active`,
        [dto.station_id],
      );

      if (!station)
        throw unprocessable('STATION_NOT_FOUND', 'Station was not found.');
    }

    await this.db().raw(
      `INSERT INTO ${APP}.ppl_recipe_params
         (recipe_id, station_id, minutes_per_batch, batch_size, is_plannable, updated_by)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (recipe_id) DO UPDATE SET
         station_id = EXCLUDED.station_id, minutes_per_batch = EXCLUDED.minutes_per_batch,
         batch_size = EXCLUDED.batch_size, is_plannable = EXCLUDED.is_plannable,
         updated_at = now(), updated_by = EXCLUDED.updated_by`,
      [
        recipeId,
        dto.station_id ?? null,
        dto.minutes_per_batch ?? null,
        dto.batch_size ?? null,
        dto.is_plannable ?? true,
        userId,
      ],
    );

    const rows = await this.listRecipeParams();

    return rows.find((r) => r.recipe_id === recipeId) as RecipeParamsRow;
  }

  /* ------------------------------ station capacity ----------------- */

  listCapacity(branchId?: string): Promise<CapacityRow[]> {
    return q<CapacityRow>(
      this.db(),
      `SELECT c.id, c.branch_id, c.station_id, s.name AS station_name, c.shift_template_id,
              t.name AS shift_name, c.capacity_minutes
         FROM ${APP}.ppl_station_capacity c
         JOIN ${APP}.kds_stations s ON s.id = c.station_id
         LEFT JOIN ${APP}.att_shift_templates t ON t.id = c.shift_template_id
        WHERE (?::uuid IS NULL OR c.branch_id = ?::uuid)
        ORDER BY s.name, t.name NULLS FIRST`,
      [branchId ?? null, branchId ?? null],
    );
  }

  async upsertCapacity(dto: UpsertCapacityDto): Promise<CapacityRow[]> {
    const station = await q1<{ id: string }>(
      this.db(),
      `SELECT id FROM ${APP}.kds_stations WHERE id = ? AND branch_id = ?`,
      [dto.station_id, dto.branch_id],
    );

    if (!station) {
      throw unprocessable(
        'STATION_NOT_FOUND',
        'Station was not found in this branch.',
      );
    }

    await this.db().raw(
      `INSERT INTO ${APP}.ppl_station_capacity (branch_id, station_id, shift_template_id, capacity_minutes)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (station_id, (COALESCE(shift_template_id, '00000000-0000-0000-0000-000000000000'::uuid)))
       DO UPDATE SET capacity_minutes = EXCLUDED.capacity_minutes, updated_at = now()`,
      [
        dto.branch_id,
        dto.station_id,
        dto.shift_template_id ?? null,
        dto.capacity_minutes,
      ],
    );

    return this.listCapacity(dto.branch_id);
  }

  async deleteCapacity(id: string): Promise<void> {
    const deleted = await this.db()('ppl_station_capacity')
      .withSchema(APP)
      .where({ id })
      .delete();

    if (deleted === 0) {
      throw notFound('CAPACITY_NOT_FOUND', 'Capacity row was not found.');
    }
  }
}
