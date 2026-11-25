import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import type { DataScope } from '../../auth/authorization/data-scope';
import { DatabaseService } from '../../database/database.service';
import { UomConversionService } from '../uom/uom-conversion.service';

import type {
  CreatePlanDto,
  ListPlansQueryDto,
  PlanLineInputDto,
  UpdatePlanLineDto,
} from './dto/planning.dto';
import type { RecipeSnapshotPayload } from './bom-engine';
import {
  APP,
  addDays,
  assertBranchInScope,
  conflict,
  d,
  documentNo,
  forbidden,
  loadSettings,
  notFound,
  q,
  q1,
  qty,
  raiseAlert,
  unprocessable,
} from './planning.util';
import type { Db } from './planning.util';

export interface PlanRow {
  id: string;
  plan_no: string;
  branch_id: string;
  plan_type: string;
  period_start: string;
  period_end: string;
  status: string;
  parent_plan_id: string | null;
  notes: string | null;
  all_manual: boolean;
  created_by: string | null;
  approved_by: string | null;
  approved_at: Date | null;
  frozen_by: string | null;
  frozen_at: Date | null;
  created_at: Date;
}

export interface PlanLineRow {
  id: string;
  plan_id: string;
  recipe_id: string;
  recipe_name: string | null;
  plan_date: string;
  planned_qty: string;
  suggested_qty: string | null;
  source: string;
  deviation_note: string | null;
  recipe_unavailable: boolean;
  station_id: string | null;
  shift_template_id: string | null;
  note: string | null;
}

export interface PlanDetail extends PlanRow {
  lines: PlanLineRow[];
  warnings: string[];
}

interface RecipeStateRow {
  id: string;
  name: string;
  status: string;
  archived_at: Date | null;
  current_version_id: string | null;
  branch_id: string | null;
  recipe_type: string;
  output_item_id: string | null;
  is_plannable: boolean | null;
}

const PLAN_COLUMNS = `p.id, p.plan_no, p.branch_id, p.plan_type, p.period_start::text, p.period_end::text,
  p.status, p.parent_plan_id, p.notes, p.all_manual, p.created_by, p.approved_by, p.approved_at,
  p.frozen_by, p.frozen_at, p.created_at`;

/*
 * FR-PPL-004 / 005 — daily and weekly production plans, approve + freeze
 * with a full recipe snapshot (BR-PPL-03 / 04).
 * AI forecasting (FR-PPL-001..003) is out of scope: lines are suggested
 * from the production history of the branch or typed by hand.
 */
@Injectable()
export class PlansService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly uom: UomConversionService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ read ------------------------------ */

  async list(query: ListPlansQueryDto, scope: DataScope): Promise<PlanRow[]> {
    if (query.branch_id) assertBranchInScope(scope, query.branch_id);

    const rows = await q<PlanRow>(
      this.db(),
      `SELECT ${PLAN_COLUMNS} FROM ${APP}.ppl_production_plans p
        WHERE (?::uuid IS NULL OR p.branch_id = ?::uuid)
          AND (?::text IS NULL OR p.status = ?::text)
          AND (?::date IS NULL OR p.period_end >= ?::date)
          AND (?::date IS NULL OR p.period_start <= ?::date)
        ORDER BY p.period_start DESC, p.created_at DESC
        LIMIT 200`,
      [
        query.branch_id ?? null,
        query.branch_id ?? null,
        query.status ?? null,
        query.status ?? null,
        query.from ?? null,
        query.from ?? null,
        query.to ?? null,
        query.to ?? null,
      ],
    );

    return rows.filter((row) => {
      try {
        assertBranchInScope(scope, row.branch_id);

        return true;
      } catch {
        return false;
      }
    });
  }

  async loadPlan(db: Db, id: string): Promise<PlanRow> {
    const row = await q1<PlanRow>(
      db,
      `SELECT ${PLAN_COLUMNS} FROM ${APP}.ppl_production_plans p WHERE p.id = ?`,
      [id],
    );

    if (!row)
      throw notFound('PLAN_NOT_FOUND', 'Production plan was not found.');

    return row;
  }

  async get(id: string, scope: DataScope): Promise<PlanDetail> {
    const plan = await this.loadPlan(this.db(), id);

    assertBranchInScope(scope, plan.branch_id);

    if (plan.status === 'draft' || plan.status === 'approved') {
      await this.refreshAvailability(this.db(), id);
    }

    const lines = await this.lines(this.db(), id);

    return {
      ...plan,
      lines,
      warnings: lines.some((l) => l.recipe_unavailable)
        ? ['RECIPE_UNAVAILABLE_LINES']
        : [],
    };
  }

  lines(db: Db, planId: string): Promise<PlanLineRow[]> {
    return q<PlanLineRow>(
      db,
      `SELECT l.id, l.plan_id, l.recipe_id, r.name AS recipe_name, l.plan_date::text,
              l.planned_qty::text, l.suggested_qty::text, l.source, l.deviation_note,
              l.recipe_unavailable, l.station_id, l.shift_template_id, l.note
         FROM ${APP}.ppl_production_plan_lines l
         JOIN ${APP}.rcp_recipes r ON r.id = l.recipe_id
        WHERE l.plan_id = ?
        ORDER BY l.plan_date, r.name`,
      [planId],
    );
  }

  /* ------------------------------ create ---------------------------- */

  async create(
    dto: CreatePlanDto,
    scope: DataScope,
    user: AuthenticatedUserContext,
  ): Promise<PlanDetail> {
    assertBranchInScope(scope, dto.branch_id);

    const branch = await q1<{ id: string }>(
      this.db(),
      `SELECT id FROM ${APP}.branches WHERE id = ?`,
      [dto.branch_id],
    );

    if (!branch) throw notFound('BRANCH_NOT_FOUND', 'Branch was not found.');

    const periodStart = dto.period_start.slice(0, 10);
    const periodEnd =
      dto.plan_type === 'weekly' ? addDays(periodStart, 6) : periodStart;

    const existing = await q1<{ id: string }>(
      this.db(),
      `SELECT id FROM ${APP}.ppl_production_plans
        WHERE branch_id = ? AND plan_type = ? AND period_start = ?::date
          AND parent_plan_id IS NULL AND status IN ('draft', 'approved', 'frozen')`,
      [dto.branch_id, dto.plan_type, periodStart],
    );

    if (existing) {
      throw conflict(
        'PLAN_ALREADY_EXISTS',
        'A plan already exists for this branch and period.',
        { existing_plan_id: existing.id },
      );
    }

    const settings = await loadSettings(this.db());
    const planId = await this.db().transaction(async (trx) => {
      const inserted = await q<{ id: string }>(
        trx,
        `INSERT INTO ${APP}.ppl_production_plans
           (plan_no, branch_id, plan_type, period_start, period_end, notes, created_by)
         VALUES (?, ?, ?, ?::date, ?::date, ?, ?) RETURNING id`,
        [
          documentNo('PLN'),
          dto.branch_id,
          dto.plan_type,
          periodStart,
          periodEnd,
          dto.notes ?? null,
          user.user.id,
        ],
      );
      const id = inserted[0].id;
      const dates: string[] = [];

      for (let day = periodStart; day <= periodEnd; day = addDays(day, 1)) {
        dates.push(day);
      }

      if (dto.auto_suggest !== false) {
        const suggestions = await q<{ recipe_id: string; avg_qty: string }>(
          trx,
          `SELECT b.recipe_id, (sum(b.actual_qty) / count(DISTINCT b.produced_at::date))::text AS avg_qty
             FROM ${APP}.rcp_production_batches b
             JOIN ${APP}.rcp_recipes r ON r.id = b.recipe_id
            WHERE b.branch_id = ? AND b.produced_at >= now() - interval '28 days'
              AND r.status = 'active' AND r.archived_at IS NULL AND r.current_version_id IS NOT NULL
              AND COALESCE((SELECT p.is_plannable FROM ${APP}.ppl_recipe_params p WHERE p.recipe_id = r.id), true)
            GROUP BY b.recipe_id`,
          [dto.branch_id],
        );

        for (const suggestion of suggestions) {
          const value = d(suggestion.avg_qty);

          if (value.lte(0)) continue;

          for (const date of dates) {
            await trx.raw(
              `INSERT INTO ${APP}.ppl_production_plan_lines
                 (plan_id, recipe_id, plan_date, planned_qty, suggested_qty, source)
               VALUES (?, ?, ?::date, ?, ?, 'history')
               ON CONFLICT (plan_id, recipe_id, plan_date) DO NOTHING`,
              [id, suggestion.recipe_id, date, qty(value), qty(value)],
            );
          }
        }
      }

      for (const line of dto.lines ?? []) {
        await this.upsertManualLine(
          trx,
          id,
          dates,
          line,
          settings.deviation_note_pct,
        );
      }

      await this.syncAllManual(trx, id);

      return id;
    });

    return this.get(planId, scope);
  }

  private async upsertManualLine(
    trx: Db,
    planId: string,
    dates: string[],
    line: PlanLineInputDto,
    deviationPct: string,
  ): Promise<void> {
    const date = (line.plan_date ?? dates[0] ?? '').slice(0, 10);

    if (!dates.includes(date)) {
      throw unprocessable(
        'LINE_DATE_OUTSIDE_PLAN',
        'The line date is outside the plan period.',
      );
    }

    await this.assertRecipeUsable(trx, line.recipe_id);

    const existing = await q1<{ id: string; suggested_qty: string | null }>(
      trx,
      `SELECT id, suggested_qty::text FROM ${APP}.ppl_production_plan_lines
        WHERE plan_id = ? AND recipe_id = ? AND plan_date = ?::date`,
      [planId, line.recipe_id, date],
    );
    const suggested = existing?.suggested_qty ?? null;

    this.assertDeviationNote(
      suggested,
      line.planned_qty,
      line.deviation_note ?? null,
      deviationPct,
    );

    if (existing) {
      await trx.raw(
        `UPDATE ${APP}.ppl_production_plan_lines
            SET planned_qty = ?, deviation_note = COALESCE(?, deviation_note),
                note = COALESCE(?, note), updated_at = now()
          WHERE id = ?`,
        [
          line.planned_qty,
          line.deviation_note ?? null,
          line.note ?? null,
          existing.id,
        ],
      );

      return;
    }

    await trx.raw(
      `INSERT INTO ${APP}.ppl_production_plan_lines
         (plan_id, recipe_id, plan_date, planned_qty, source, deviation_note, note)
       VALUES (?, ?, ?::date, ?, 'manual', ?, ?)`,
      [
        planId,
        line.recipe_id,
        date,
        line.planned_qty,
        line.deviation_note ?? null,
        line.note ?? null,
      ],
    );
  }

  private assertDeviationNote(
    suggested: string | null,
    planned: number,
    note: string | null,
    thresholdPct: string,
  ): void {
    if (suggested === null || d(suggested).lte(0)) return;

    const deviation = d(planned).minus(suggested).abs().div(suggested).mul(100);

    if (deviation.gt(thresholdPct) && !note) {
      throw unprocessable(
        'DEVIATION_NOTE_REQUIRED',
        `The quantity differs from the suggestion by more than ${thresholdPct}%: a note is required.`,
        { deviation_pct: deviation.toFixed(2) },
      );
    }
  }

  private async assertRecipeUsable(db: Db, recipeId: string): Promise<void> {
    const recipe = await this.recipeState(db, recipeId);

    if (!recipe) throw notFound('RECIPE_NOT_FOUND', 'Recipe was not found.');

    if (
      recipe.status !== 'active' ||
      recipe.archived_at !== null ||
      !recipe.current_version_id
    ) {
      throw unprocessable(
        'RECIPE_UNAVAILABLE',
        'The recipe is not active or has no approved version.',
      );
    }

    if (recipe.is_plannable === false) {
      throw unprocessable(
        'RECIPE_NOT_PLANNABLE',
        'The recipe is not plannable.',
      );
    }
  }

  private recipeState(
    db: Db,
    recipeId: string,
  ): Promise<RecipeStateRow | undefined> {
    return q1<RecipeStateRow>(
      db,
      `SELECT r.id, r.name, r.status, r.archived_at, r.current_version_id, r.branch_id,
              r.recipe_type, r.output_item_id,
              (SELECT p.is_plannable FROM ${APP}.ppl_recipe_params p WHERE p.recipe_id = r.id) AS is_plannable
         FROM ${APP}.rcp_recipes r WHERE r.id = ?`,
      [recipeId],
    );
  }

  private async syncAllManual(db: Db, planId: string): Promise<void> {
    await db.raw(
      `UPDATE ${APP}.ppl_production_plans p
          SET all_manual = NOT EXISTS (
                SELECT 1 FROM ${APP}.ppl_production_plan_lines l
                 WHERE l.plan_id = p.id AND l.source = 'history')
        WHERE p.id = ?`,
      [planId],
    );
  }

  /* flags lines whose recipe was archived / lost its approved version */
  async refreshAvailability(db: Db, planId: string): Promise<void> {
    await db.raw(
      `UPDATE ${APP}.ppl_production_plan_lines l
          SET recipe_unavailable = (r.status <> 'active' OR r.archived_at IS NOT NULL OR r.current_version_id IS NULL)
         FROM ${APP}.rcp_recipes r
        WHERE r.id = l.recipe_id AND l.plan_id = ?
          AND l.recipe_unavailable IS DISTINCT FROM (r.status <> 'active' OR r.archived_at IS NOT NULL OR r.current_version_id IS NULL)`,
      [planId],
    );
  }

  /* ------------------------------ lines ----------------------------- */

  private async editablePlan(
    db: Db,
    planId: string,
    scope: DataScope,
  ): Promise<PlanRow> {
    const plan = await this.loadPlan(db, planId);

    assertBranchInScope(scope, plan.branch_id);

    if (plan.status === 'frozen') {
      throw conflict(
        'PLAN_FROZEN',
        'A frozen plan cannot be edited; create a revision plan instead.',
        {
          revise_endpoint: `/api/v1/production-plans/${planId}/actions/revise`,
        },
      );
    }

    if (plan.status !== 'draft' && plan.status !== 'approved') {
      throw conflict('PLAN_NOT_EDITABLE', 'This plan can no longer be edited.');
    }

    return plan;
  }

  async addLine(
    planId: string,
    dto: PlanLineInputDto,
    scope: DataScope,
  ): Promise<PlanDetail> {
    const settings = await loadSettings(this.db());

    await this.db().transaction(async (trx) => {
      const plan = await this.editablePlan(trx, planId, scope);
      const dates: string[] = [];

      for (
        let day = plan.period_start;
        day <= plan.period_end;
        day = addDays(day, 1)
      ) {
        dates.push(day);
      }

      await this.upsertManualLine(
        trx,
        planId,
        dates,
        dto,
        settings.deviation_note_pct,
      );
      await this.syncAllManual(trx, planId);
    });

    return this.get(planId, scope);
  }

  async updateLine(
    planId: string,
    lineId: string,
    dto: UpdatePlanLineDto,
    scope: DataScope,
  ): Promise<PlanDetail> {
    const settings = await loadSettings(this.db());

    await this.db().transaction(async (trx) => {
      await this.editablePlan(trx, planId, scope);

      const line = await q1<{
        id: string;
        suggested_qty: string | null;
        planned_qty: string;
        deviation_note: string | null;
      }>(
        trx,
        `SELECT id, suggested_qty::text, planned_qty::text, deviation_note
           FROM ${APP}.ppl_production_plan_lines WHERE id = ? AND plan_id = ?`,
        [lineId, planId],
      );

      if (!line) throw notFound('LINE_NOT_FOUND', 'Plan line was not found.');

      const nextQty = dto.planned_qty ?? Number(line.planned_qty);
      const nextNote = dto.deviation_note ?? line.deviation_note;

      this.assertDeviationNote(
        line.suggested_qty,
        nextQty,
        nextNote,
        settings.deviation_note_pct,
      );

      await trx.raw(
        `UPDATE ${APP}.ppl_production_plan_lines
            SET planned_qty = ?, deviation_note = ?, note = COALESCE(?, note),
                station_id = CASE WHEN ? THEN ? ELSE station_id END,
                shift_template_id = CASE WHEN ? THEN ? ELSE shift_template_id END,
                updated_at = now()
          WHERE id = ?`,
        [
          nextQty,
          nextNote,
          dto.note ?? null,
          dto.station_id !== undefined,
          dto.station_id ?? null,
          dto.shift_template_id !== undefined,
          dto.shift_template_id ?? null,
          lineId,
        ],
      );
    });

    return this.get(planId, scope);
  }

  async removeLine(
    planId: string,
    lineId: string,
    scope: DataScope,
  ): Promise<void> {
    await this.db().transaction(async (trx) => {
      await this.editablePlan(trx, planId, scope);

      const deleted = await trx('ppl_production_plan_lines')
        .withSchema(APP)
        .where({ id: lineId, plan_id: planId })
        .delete();

      if (deleted === 0)
        throw notFound('LINE_NOT_FOUND', 'Plan line was not found.');

      await this.syncAllManual(trx, planId);
    });
  }

  /* ------------------------------ state changes --------------------- */

  async approve(
    planId: string,
    scope: DataScope,
    user: AuthenticatedUserContext,
  ): Promise<PlanDetail> {
    const settings = await loadSettings(this.db());

    await this.db().transaction(async (trx) => {
      const plan = await this.loadPlan(trx, planId);

      assertBranchInScope(scope, plan.branch_id);

      if (plan.status !== 'draft') {
        throw conflict('PLAN_NOT_DRAFT', 'Only a draft plan can be approved.');
      }

      if (settings.strict_maker_checker && plan.created_by === user.user.id) {
        throw forbidden(
          'SELF_APPROVAL_FORBIDDEN',
          'You cannot approve a plan you created.',
        );
      }

      await this.refreshAvailability(trx, planId);

      const lines = await this.lines(trx, planId);

      if (lines.length === 0) {
        throw unprocessable('PLAN_EMPTY', 'The plan has no lines.');
      }

      const broken = lines.filter((l) => l.recipe_unavailable);

      if (broken.length > 0) {
        throw unprocessable(
          'VALIDATION_ERROR',
          'Remove or replace the lines whose recipe is unavailable.',
          { line_ids: broken.map((l) => l.id) },
        );
      }

      await trx.raw(
        `UPDATE ${APP}.ppl_production_plans
            SET status = 'approved', approved_by = ?, approved_at = now(), updated_at = now()
          WHERE id = ?`,
        [user.user.id, planId],
      );
    });

    return this.get(planId, scope);
  }

  async freeze(
    planId: string,
    scope: DataScope,
    user: AuthenticatedUserContext,
  ): Promise<PlanDetail> {
    await this.db().transaction(async (trx) => {
      const plan = await this.loadPlan(trx, planId);

      assertBranchInScope(scope, plan.branch_id);

      if (plan.status !== 'approved') {
        throw conflict(
          'PLAN_NOT_APPROVED',
          'Only an approved plan can be frozen.',
        );
      }

      await this.refreshAvailability(trx, planId);

      const lines = await this.lines(trx, planId);

      if (lines.some((l) => l.recipe_unavailable)) {
        throw unprocessable(
          'VALIDATION_ERROR',
          'A recipe of the plan became unavailable.',
        );
      }

      await this.buildSnapshots(trx, planId, plan.branch_id, [
        ...new Set(lines.map((l) => l.recipe_id)),
      ]);

      await trx.raw(
        `UPDATE ${APP}.ppl_production_plans
            SET status = 'frozen', frozen_by = ?, frozen_at = now(), updated_at = now()
          WHERE id = ?`,
        [user.user.id, planId],
      );
    });

    return this.get(planId, scope);
  }

  async cancel(
    planId: string,
    reason: string,
    scope: DataScope,
  ): Promise<PlanDetail> {
    const plan = await this.loadPlan(this.db(), planId);

    assertBranchInScope(scope, plan.branch_id);

    if (plan.status === 'closed' || plan.status === 'cancelled') {
      throw conflict('PLAN_NOT_EDITABLE', 'This plan is already finished.');
    }

    await this.db().raw(
      `UPDATE ${APP}.ppl_production_plans
          SET status = 'cancelled', cancelled_at = now(), cancel_reason = ?, updated_at = now()
        WHERE id = ?`,
      [reason, planId],
    );

    return this.get(planId, scope);
  }

  async close(planId: string, scope: DataScope): Promise<PlanDetail> {
    const plan = await this.loadPlan(this.db(), planId);

    assertBranchInScope(scope, plan.branch_id);

    if (plan.status !== 'frozen') {
      throw conflict('PLAN_NOT_FROZEN', 'Only a frozen plan can be closed.');
    }

    await this.db().raw(
      `UPDATE ${APP}.ppl_production_plans SET status = 'closed', closed_at = now(), updated_at = now() WHERE id = ?`,
      [planId],
    );

    return this.get(planId, scope);
  }

  /* a new draft linked to a frozen plan (the frozen one is untouched) */
  async revise(
    planId: string,
    scope: DataScope,
    user: AuthenticatedUserContext,
  ): Promise<PlanDetail> {
    const plan = await this.loadPlan(this.db(), planId);

    assertBranchInScope(scope, plan.branch_id);

    if (plan.status !== 'frozen') {
      throw conflict('PLAN_NOT_FROZEN', 'Only a frozen plan can be revised.');
    }

    const open = await q1<{ id: string }>(
      this.db(),
      `SELECT id FROM ${APP}.ppl_production_plans
        WHERE parent_plan_id = ? AND status IN ('draft', 'approved')`,
      [planId],
    );

    if (open) {
      throw conflict(
        'REVISION_IN_PROGRESS',
        'A revision of this plan is already open.',
        {
          existing_plan_id: open.id,
        },
      );
    }

    const newId = await this.db().transaction(async (trx) => {
      const inserted = await q<{ id: string }>(
        trx,
        `INSERT INTO ${APP}.ppl_production_plans
           (plan_no, branch_id, plan_type, period_start, period_end, parent_plan_id, notes, created_by)
         VALUES (?, ?, ?, ?::date, ?::date, ?, ?, ?) RETURNING id`,
        [
          documentNo('PLN'),
          plan.branch_id,
          plan.plan_type,
          plan.period_start,
          plan.period_end,
          planId,
          `Revision of ${plan.plan_no}`,
          user.user.id,
        ],
      );
      const id = inserted[0].id;

      await trx.raw(
        `INSERT INTO ${APP}.ppl_production_plan_lines
           (plan_id, recipe_id, plan_date, planned_qty, suggested_qty, source, deviation_note, station_id, shift_template_id, note)
         SELECT ?, recipe_id, plan_date, planned_qty, suggested_qty, source, deviation_note, station_id, shift_template_id, note
           FROM ${APP}.ppl_production_plan_lines WHERE plan_id = ?`,
        [id, planId],
      );
      await this.syncAllManual(trx, id);

      return id;
    });

    return this.get(newId, scope);
  }

  /* ------------------------------ snapshots ------------------------- */

  /*
   * BR-PPL-04: the recipe tree (menu recipes and every prep recipe they use,
   * up to 5 levels) is copied at freeze time and is the only input of the
   * explosion afterwards.
   */
  private async buildSnapshots(
    trx: Db,
    planId: string,
    branchId: string,
    recipeIds: string[],
  ): Promise<void> {
    const done = new Set<string>();
    let frontier = recipeIds;

    await trx.raw(`DELETE FROM ${APP}.ppl_recipe_snapshots WHERE plan_id = ?`, [
      planId,
    ]);

    for (let level = 0; level <= 5 && frontier.length > 0; level += 1) {
      const next: string[] = [];

      for (const recipeId of frontier) {
        if (done.has(recipeId)) continue;

        done.add(recipeId);

        const payload = await this.snapshotOf(trx, recipeId);

        await trx.raw(
          `INSERT INTO ${APP}.ppl_recipe_snapshots (plan_id, recipe_id, version_id, snapshot_payload)
           VALUES (?, ?, ?, ?::jsonb)`,
          [planId, recipeId, payload.version_id, JSON.stringify(payload)],
        );

        for (const ing of payload.ingredients) {
          if (ing.is_optional) continue;

          const producer = await q1<{ id: string }>(
            trx,
            `SELECT id FROM ${APP}.rcp_recipes
              WHERE recipe_type = 'prep' AND output_item_id = ? AND status = 'active'
                AND archived_at IS NULL AND current_version_id IS NOT NULL
                AND (branch_id IS NULL OR branch_id = ?) AND id <> ?
              ORDER BY (branch_id IS NULL) ASC LIMIT 1`,
            [ing.item_id, branchId, recipeId],
          );

          if (producer && !done.has(producer.id)) next.push(producer.id);
        }
      }

      frontier = next;
    }

    if (frontier.length > 0) {
      throw unprocessable(
        'BOM_TOO_DEEP',
        'Recipes can be nested 5 levels at most.',
      );
    }
  }

  private async snapshotOf(
    db: Db,
    recipeId: string,
  ): Promise<RecipeSnapshotPayload> {
    const head = await q1<{
      id: string;
      name: string;
      recipe_type: 'menu' | 'prep';
      branch_id: string | null;
      output_item_id: string | null;
      version_id: string;
      version_no: number;
      yield_qty: string;
      yield_uom_id: string;
      base_uom_id: string | null;
    }>(
      db,
      `SELECT r.id, r.name, r.recipe_type, r.branch_id, r.output_item_id, v.id AS version_id,
              v.version_no, v.yield_qty::text, v.yield_uom_id, i.base_uom_id
         FROM ${APP}.rcp_recipes r
         JOIN ${APP}.rcp_recipe_versions v ON v.id = r.current_version_id
         LEFT JOIN ${APP}.inv_items i ON i.id = r.output_item_id
        WHERE r.id = ?`,
      [recipeId],
    );

    if (!head)
      throw unprocessable(
        'RECIPE_UNAVAILABLE',
        'A recipe has no approved version.',
      );

    const ingredients = await q<{
      item_id: string;
      item_name: string;
      base_qty: string;
      is_optional: boolean;
    }>(
      db,
      `SELECT g.inventory_item_id AS item_id, i.name AS item_name, g.base_qty::text, g.is_optional
         FROM ${APP}.rcp_recipe_ingredients g
         JOIN ${APP}.inv_items i ON i.id = g.inventory_item_id
        WHERE g.version_id = ? ORDER BY g.sort_order`,
      [head.version_id],
    );

    let outputBase: string | null = null;

    if (
      head.recipe_type === 'prep' &&
      head.output_item_id &&
      head.base_uom_id
    ) {
      if (head.base_uom_id === head.yield_uom_id) {
        outputBase = head.yield_qty;
      } else {
        const converted = await this.uom.convert({
          item_id: head.output_item_id,
          from_unit_id: head.yield_uom_id,
          to_unit_id: head.base_uom_id,
          qty: Number(head.yield_qty),
        });

        outputBase = String(converted.qty_converted);
      }
    }

    return {
      recipe_id: head.id,
      name: head.name,
      recipe_type: head.recipe_type,
      branch_id: head.branch_id,
      version_id: head.version_id,
      version_no: head.version_no,
      output_item_id: head.output_item_id,
      yield_qty: head.yield_qty,
      yield_uom_id: head.yield_uom_id,
      output_base_qty: outputBase,
      ingredients,
    };
  }

  async snapshots(
    planId: string,
    scope: DataScope,
  ): Promise<RecipeSnapshotPayload[]> {
    const plan = await this.loadPlan(this.db(), planId);

    assertBranchInScope(scope, plan.branch_id);

    const rows = await q<{ snapshot_payload: RecipeSnapshotPayload }>(
      this.db(),
      `SELECT snapshot_payload FROM ${APP}.ppl_recipe_snapshots WHERE plan_id = ? ORDER BY created_at`,
      [planId],
    );

    return rows.map((row) => row.snapshot_payload);
  }

  /* approved plans that start today and are still not frozen */
  async remindUnfrozen(): Promise<number> {
    const rows = await q<{ id: string; plan_no: string; branch_id: string }>(
      this.db(),
      `SELECT id, plan_no, branch_id FROM ${APP}.ppl_production_plans
        WHERE status = 'approved' AND period_start <= CURRENT_DATE`,
    );

    for (const row of rows) {
      await raiseAlert(this.db(), {
        alert_type: 'unfrozen_plan',
        severity: 'warning',
        branch_id: row.branch_id,
        recipe_id: null,
        ref_id: row.id,
        message: `Plan ${row.plan_no} is approved but not frozen and its period has started.`,
        dedupe_key: `unfrozen:${row.id}`,
      });
    }

    return rows.length;
  }
}
