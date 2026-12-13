import { randomUUID } from 'crypto';

import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import type { DataScope } from '../../auth/authorization/data-scope';
import { DatabaseService } from '../../database/database.service';

import type {
  AttributeWasteDto,
  ClarityQueryDto,
  CreateActionDto,
  ListActionsQueryDto,
  ListAlertsQueryDto,
  UpdateActionDto,
  WasteListQueryDto,
} from './dto/planning.dto';
import {
  APP,
  assertBranchInScope,
  conflict,
  forbidden,
  hasPermission,
  loadSettings,
  notFound,
  q,
  q1,
  raiseAlert,
  stationIdsOf,
  today,
} from './planning.util';

export interface ActionRow {
  id: string;
  title: string;
  description: string | null;
  branch_id: string;
  station_id: string | null;
  recipe_id: string | null;
  severity: string;
  status: string;
  owner_user_id: string | null;
  due_date: string | null;
  last_activity_at: Date;
  escalated_count: number;
  created_at: Date;
}

export interface AlertRow {
  id: string;
  alert_type: string;
  severity: string;
  branch_id: string | null;
  recipe_id: string | null;
  ref_id: string | null;
  message: string;
  status: string;
  created_at: Date;
}

export interface WasteRow {
  id: string;
  movement_id: string | null;
  branch_id: string;
  recipe_id: string | null;
  station_id: string | null;
  item_id: string | null;
  root_cause: string;
  impact_value: string;
  incident_at: Date;
  notes: string | null;
  attributed_by: string;
  attributed_at: Date;
  superseded_by: string | null;
}

export interface UnattributedRow {
  movement_id: string;
  item_id: string;
  item_name: string;
  qty: string;
  created_at: Date;
  hours_waiting: string;
  overdue: boolean;
}

export interface ClarityDashboard {
  branch_id: string;
  station_id: string | null;
  date: string;
  plans: {
    id: string;
    plan_no: string;
    status: string;
    fulfillment_pct: string | null;
  }[];
  bottlenecks_today: number;
  open_alerts: number;
  open_actions: Record<string, number>;
  overdue_unattributed_waste: number;
  waste_by_cause: {
    root_cause: string;
    incidents: number;
    impact_value: string;
  }[];
  recipes_in_monitoring: {
    proposal_id: string;
    recipe_id: string;
    status: string;
  }[];
  proposals_waiting: { proposal_id: string; status: string }[];
}

const SEVERITIES = ['info', 'warning', 'critical'];

/*
 * FR-PPL-026 / 027 / 028 — kitchen clarity dashboard (a station chef sees
 * only the own station, BR-PPL-06), waste root cause attribution (the first
 * record is never overwritten, BR-PPL-08), proactive alert after N repeats
 * of one cause on one recipe (BR-PPL-09) and improvement actions escalated
 * after 30 days without an update (BR-PPL-10).
 * Waste incidents are the 'waste' stock movements; QLT's own waste log can
 * reuse movement_id once it exists.
 */
@Injectable()
export class ClarityService {
  constructor(private readonly databaseService: DatabaseService) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ dashboard ------------------------- */

  async dashboard(
    query: ClarityQueryDto,
    scope: DataScope,
    user: AuthenticatedUserContext,
  ): Promise<ClarityDashboard> {
    assertBranchInScope(scope, query.branch_id);

    let stationId = query.station_id ?? null;

    if (!hasPermission(user, 'ppl.clarity.view_branch')) {
      const own = stationIdsOf(user);

      if (own.length === 0) {
        throw forbidden(
          'STATION_REQUIRED',
          'Your role sees its own station only, and none is assigned.',
        );
      }

      if (stationId && !own.includes(stationId)) {
        throw forbidden(
          'STATION_SCOPE_DENIED',
          'You can only see your own station.',
        );
      }

      stationId = stationId ?? own[0];
    }

    const date = (query.date ?? today()).slice(0, 10);
    const settings = await loadSettings(this.db());
    const plans = await q<{
      id: string;
      plan_no: string;
      status: string;
      planned: string;
      actual: string;
    }>(
      this.db(),
      `SELECT p.id, p.plan_no, p.status,
              COALESCE(sum(l.planned_qty), 0)::text AS planned,
              COALESCE(sum((SELECT sum(k.actual_qty) FROM ${APP}.ppl_execution_links k WHERE k.line_id = l.id)), 0)::text AS actual
         FROM ${APP}.ppl_production_plans p
         JOIN ${APP}.ppl_production_plan_lines l ON l.plan_id = p.id AND l.plan_date = ?::date
        WHERE p.branch_id = ? AND p.status IN ('approved', 'frozen', 'closed')
          AND (?::uuid IS NULL OR l.station_id = ?::uuid OR EXISTS (
                SELECT 1 FROM ${APP}.ppl_recipe_params rp WHERE rp.recipe_id = l.recipe_id AND rp.station_id = ?::uuid))
        GROUP BY p.id, p.plan_no, p.status`,
      [date, query.branch_id, stationId, stationId, stationId],
    );
    const load = await q1<{ n: string }>(
      this.db(),
      `SELECT count(*)::text AS n FROM (
         SELECT s.station_id, s.shift_template_id
           FROM ${APP}.ppl_schedule_slots s
           JOIN ${APP}.ppl_production_plans p ON p.id = s.plan_id
           JOIN ${APP}.ppl_station_capacity c ON c.station_id = s.station_id
            AND (c.shift_template_id IS NOT DISTINCT FROM s.shift_template_id OR c.shift_template_id IS NULL)
          WHERE p.branch_id = ? AND s.plan_date = ?::date AND (?::uuid IS NULL OR s.station_id = ?::uuid)
          GROUP BY s.station_id, s.shift_template_id, c.capacity_minutes
         HAVING sum(s.minutes) >= c.capacity_minutes * ?::numeric / 100) x`,
      [
        query.branch_id,
        date,
        stationId,
        stationId,
        settings.capacity_alert_pct,
      ],
    );
    const alerts = await q1<{ n: string }>(
      this.db(),
      `SELECT count(*)::text AS n FROM ${APP}.ppl_alerts WHERE status = 'open' AND (branch_id = ? OR branch_id IS NULL)`,
      [query.branch_id],
    );
    const actions = await q<{ severity: string; n: string }>(
      this.db(),
      `SELECT severity, count(*)::text AS n FROM ${APP}.ppl_improvement_actions
        WHERE branch_id = ? AND status IN ('open', 'in_progress')
          AND (?::uuid IS NULL OR station_id = ?::uuid)
        GROUP BY severity`,
      [query.branch_id, stationId, stationId],
    );
    const unattributed = await this.unattributed(query.branch_id, true, scope);
    const causes = await q<{
      root_cause: string;
      incidents: string;
      impact: string;
    }>(
      this.db(),
      `SELECT root_cause, count(*)::text AS incidents, COALESCE(sum(impact_value), 0)::text AS impact
         FROM ${APP}.ppl_waste_attributions
        WHERE branch_id = ? AND superseded_by IS NULL AND incident_at >= now() - interval '30 days'
          AND (?::uuid IS NULL OR station_id = ?::uuid)
        GROUP BY root_cause ORDER BY 2 DESC`,
      [query.branch_id, stationId, stationId],
    );
    const monitoring = await q<{
      proposal_id: string;
      recipe_id: string;
      status: string;
    }>(
      this.db(),
      `SELECT proposal_id, recipe_id, status FROM ${APP}.ppl_release_monitoring WHERE status IN ('active', 'critical')`,
    );
    const waiting = await q<{ proposal_id: string; status: string }>(
      this.db(),
      `SELECT id AS proposal_id, status FROM ${APP}.ppl_change_proposals
        WHERE status IN ('chef_review', 'cfo_review', 'approved', 'scheduled')`,
    );
    const openActions: Record<string, number> = {
      info: 0,
      warning: 0,
      critical: 0,
    };

    for (const row of actions) openActions[row.severity] = Number(row.n);

    return {
      branch_id: query.branch_id,
      station_id: stationId,
      date,
      plans: plans.map((p) => ({
        id: p.id,
        plan_no: p.plan_no,
        status: p.status,
        fulfillment_pct:
          Number(p.planned) > 0
            ? ((Number(p.actual) / Number(p.planned)) * 100).toFixed(2)
            : null,
      })),
      bottlenecks_today: Number(load?.n ?? 0),
      open_alerts: Number(alerts?.n ?? 0),
      open_actions: openActions,
      overdue_unattributed_waste: unattributed.length,
      waste_by_cause: causes.map((c) => ({
        root_cause: c.root_cause,
        incidents: Number(c.incidents),
        impact_value: Number(c.impact).toFixed(4),
      })),
      recipes_in_monitoring: monitoring,
      proposals_waiting: waiting,
    };
  }

  /* ------------------------------ waste attribution ----------------- */

  async attribute(
    dto: AttributeWasteDto,
    scope: DataScope,
    user: AuthenticatedUserContext,
  ): Promise<WasteRow> {
    assertBranchInScope(scope, dto.branch_id);

    if (dto.movement_id) {
      const movement = await q1<{
        id: string;
        branch_id: string | null;
        created_at: Date;
        item_id: string;
      }>(
        this.db(),
        `SELECT id, branch_id, created_at, item_id FROM ${APP}.inv_stock_movements
          WHERE id = ? AND movement_type = 'waste'`,
        [dto.movement_id],
      );

      if (!movement)
        throw notFound(
          'WASTE_MOVEMENT_NOT_FOUND',
          'Waste movement was not found.',
        );
    }

    const newId = randomUUID();
    const row = await this.db().transaction(async (trx) => {
      /* BR-PPL-08: a correction supersedes the earlier record, it never edits it */
      if (dto.movement_id) {
        await trx.raw(
          `UPDATE ${APP}.ppl_waste_attributions SET superseded_by = ?
            WHERE movement_id = ? AND superseded_by IS NULL`,
          [newId, dto.movement_id],
        );
      }

      const inserted = await q<WasteRow>(
        trx,
        `INSERT INTO ${APP}.ppl_waste_attributions
           (id, movement_id, branch_id, recipe_id, station_id, item_id, root_cause, impact_value,
            incident_at, notes, attributed_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?::timestamptz, now()), ?, ?)
         RETURNING id, movement_id, branch_id, recipe_id, station_id, item_id, root_cause,
                   impact_value::text, incident_at, notes, attributed_by, attributed_at, superseded_by`,
        [
          newId,
          dto.movement_id ?? null,
          dto.branch_id,
          dto.recipe_id ?? null,
          dto.station_id ?? null,
          dto.item_id ?? null,
          dto.root_cause,
          dto.impact_value ?? 0,
          dto.incident_at ?? null,
          dto.notes ?? null,
          user.user.id,
        ],
      );

      return inserted[0];
    });

    await this.checkRepeats(
      dto.branch_id,
      dto.recipe_id ?? null,
      dto.root_cause,
    );

    return row;
  }

  /* BR-PPL-09: N repeats of one cause on one recipe inside the window */
  private async checkRepeats(
    branchId: string,
    recipeId: string | null,
    cause: string,
  ): Promise<void> {
    if (!recipeId) return;

    const settings = await loadSettings(this.db());
    const count = await q1<{ n: string }>(
      this.db(),
      `SELECT count(*)::text AS n FROM ${APP}.ppl_waste_attributions
        WHERE recipe_id = ? AND root_cause = ? AND superseded_by IS NULL
          AND incident_at >= now() - (?::int * interval '1 day')`,
      [recipeId, cause, settings.waste_repeat_days],
    );

    if (Number(count?.n ?? 0) >= settings.waste_repeat_count) {
      await raiseAlert(this.db(), {
        alert_type: 'waste_repeat',
        severity: 'warning',
        branch_id: branchId,
        recipe_id: recipeId,
        ref_id: null,
        message: `Waste cause "${cause}" repeated ${count?.n ?? ''} times in ${settings.waste_repeat_days} days on the same recipe.`,
        payload: { root_cause: cause },
        dedupe_key: `waste_repeat:${recipeId}:${cause}:${today()}`,
      });
    }
  }

  list(query: WasteListQueryDto, scope: DataScope): Promise<WasteRow[]> {
    if (query.branch_id) assertBranchInScope(scope, query.branch_id);

    return q<WasteRow>(
      this.db(),
      `SELECT id, movement_id, branch_id, recipe_id, station_id, item_id, root_cause, impact_value::text,
              incident_at, notes, attributed_by, attributed_at, superseded_by
         FROM ${APP}.ppl_waste_attributions
        WHERE (?::uuid IS NULL OR branch_id = ?::uuid) AND (?::uuid IS NULL OR recipe_id = ?::uuid)
        ORDER BY incident_at DESC LIMIT 300`,
      [
        query.branch_id ?? null,
        query.branch_id ?? null,
        query.recipe_id ?? null,
        query.recipe_id ?? null,
      ],
    );
  }

  /* BR-PPL-07: waste with no cause; overdue after 48 hours */
  async unattributed(
    branchId: string,
    overdueOnly: boolean,
    scope: DataScope,
  ): Promise<UnattributedRow[]> {
    assertBranchInScope(scope, branchId);

    return q<UnattributedRow>(
      this.db(),
      `SELECT m.id AS movement_id, m.item_id, i.name AS item_name, abs(m.qty_signed)::text AS qty,
              m.created_at,
              round(extract(epoch FROM (now() - m.created_at)) / 3600)::text AS hours_waiting,
              (m.created_at < now() - interval '48 hours') AS overdue
         FROM ${APP}.inv_stock_movements m
         JOIN ${APP}.inv_items i ON i.id = m.item_id
        WHERE m.movement_type = 'waste' AND m.branch_id = ?
          AND NOT EXISTS (SELECT 1 FROM ${APP}.ppl_waste_attributions a
                           WHERE a.movement_id = m.id AND a.superseded_by IS NULL)
          AND (? = false OR m.created_at < now() - interval '48 hours')
        ORDER BY m.created_at LIMIT 300`,
      [branchId, overdueOnly],
    );
  }

  /* ------------------------------ alerts ---------------------------- */

  listAlerts(query: ListAlertsQueryDto, scope: DataScope): Promise<AlertRow[]> {
    if (query.branch_id) assertBranchInScope(scope, query.branch_id);

    return q<AlertRow>(
      this.db(),
      `SELECT id, alert_type, severity, branch_id, recipe_id, ref_id, message, status, created_at
         FROM ${APP}.ppl_alerts
        WHERE (?::uuid IS NULL OR branch_id = ?::uuid) AND (?::text IS NULL OR status = ?::text)
        ORDER BY created_at DESC LIMIT 300`,
      [
        query.branch_id ?? null,
        query.branch_id ?? null,
        query.status ?? null,
        query.status ?? null,
      ],
    );
  }

  async resolveAlert(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<void> {
    const result = await this.db().raw<{ rowCount: number }>(
      `UPDATE ${APP}.ppl_alerts SET status = 'resolved', resolved_at = now(), resolved_by = ?
        WHERE id = ? AND status = 'open'`,
      [user.user.id, id],
    );

    if (result.rowCount === 0)
      throw notFound('ALERT_NOT_FOUND', 'Open alert was not found.');
  }

  /* ------------------------------ improvement actions --------------- */

  listActions(
    query: ListActionsQueryDto,
    scope: DataScope,
  ): Promise<ActionRow[]> {
    if (query.branch_id) assertBranchInScope(scope, query.branch_id);

    return q<ActionRow>(
      this.db(),
      `SELECT id, title, description, branch_id, station_id, recipe_id, severity, status, owner_user_id,
              due_date::text, last_activity_at, escalated_count, created_at
         FROM ${APP}.ppl_improvement_actions
        WHERE (?::uuid IS NULL OR branch_id = ?::uuid) AND (?::text IS NULL OR status = ?::text)
        ORDER BY created_at DESC LIMIT 300`,
      [
        query.branch_id ?? null,
        query.branch_id ?? null,
        query.status ?? null,
        query.status ?? null,
      ],
    );
  }

  async createAction(
    dto: CreateActionDto,
    scope: DataScope,
    user: AuthenticatedUserContext,
  ): Promise<ActionRow> {
    assertBranchInScope(scope, dto.branch_id);

    const rows = await q<{ id: string }>(
      this.db(),
      `INSERT INTO ${APP}.ppl_improvement_actions
         (title, description, branch_id, station_id, recipe_id, source_alert_id, severity, owner_user_id,
          due_date, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?::date, ?) RETURNING id`,
      [
        dto.title,
        dto.description ?? null,
        dto.branch_id,
        dto.station_id ?? null,
        dto.recipe_id ?? null,
        dto.source_alert_id ?? null,
        dto.severity ?? 'info',
        dto.owner_user_id ?? null,
        dto.due_date ?? null,
        user.user.id,
      ],
    );

    return this.getAction(rows[0].id);
  }

  async getAction(id: string): Promise<ActionRow> {
    const row = await q1<ActionRow>(
      this.db(),
      `SELECT id, title, description, branch_id, station_id, recipe_id, severity, status, owner_user_id,
              due_date::text, last_activity_at, escalated_count, created_at
         FROM ${APP}.ppl_improvement_actions WHERE id = ?`,
      [id],
    );

    if (!row)
      throw notFound('ACTION_NOT_FOUND', 'Improvement action was not found.');

    return row;
  }

  async updateAction(id: string, dto: UpdateActionDto): Promise<ActionRow> {
    const current = await this.getAction(id);

    if (current.status === 'done' || current.status === 'cancelled') {
      throw conflict('ACTION_CLOSED', 'The action is already closed.');
    }

    await this.db().raw(
      `UPDATE ${APP}.ppl_improvement_actions
          SET title = COALESCE(?, title), description = COALESCE(?, description),
              status = COALESCE(?, status), owner_user_id = COALESCE(?, owner_user_id),
              due_date = COALESCE(?::date, due_date), last_activity_at = now(),
              closed_at = CASE WHEN COALESCE(?, status) IN ('done', 'cancelled') THEN now() ELSE closed_at END
        WHERE id = ?`,
      [
        dto.title ?? null,
        dto.description ?? null,
        dto.status ?? null,
        dto.owner_user_id ?? null,
        dto.due_date ?? null,
        dto.status ?? null,
        id,
      ],
    );

    return this.getAction(id);
  }

  /* BR-PPL-10: 30 days without an update -> one severity step up + alert for the regional ops manager */
  async escalateStale(): Promise<number> {
    const settings = await loadSettings(this.db());
    const stale = await q<{
      id: string;
      severity: string;
      branch_id: string;
      title: string;
    }>(
      this.db(),
      `SELECT id, severity, branch_id, title FROM ${APP}.ppl_improvement_actions
        WHERE status IN ('open', 'in_progress')
          AND last_activity_at < now() - (?::int * interval '1 day')
          AND (last_escalated_at IS NULL OR last_escalated_at < now() - (?::int * interval '1 day'))`,
      [settings.escalation_days, settings.escalation_days],
    );

    for (const row of stale) {
      const index = SEVERITIES.indexOf(row.severity);
      const next = SEVERITIES[Math.min(index + 1, SEVERITIES.length - 1)];

      await this.db().raw(
        `UPDATE ${APP}.ppl_improvement_actions
            SET severity = ?, escalated_count = escalated_count + 1, last_escalated_at = now()
          WHERE id = ?`,
        [next, row.id],
      );
      await raiseAlert(this.db(), {
        alert_type: 'improvement_escalated',
        severity: next === 'critical' ? 'critical' : 'warning',
        branch_id: row.branch_id,
        recipe_id: null,
        ref_id: row.id,
        message: `Improvement action "${row.title}" has had no update for ${settings.escalation_days} days and is now ${next}. Regional operations manager to be notified.`,
        dedupe_key: `escalated:${row.id}:${today()}`,
      });
    }

    return stale.length;
  }
}
