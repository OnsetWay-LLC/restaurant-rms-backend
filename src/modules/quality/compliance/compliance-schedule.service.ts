import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';

import type { DataScope } from '../../../auth/authorization/data-scope';
import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { QualityAlertsService } from '../alerts/quality-alerts.service';
import { APP, localDate, rawRows, scopeSql } from '../common/quality.util';
import type { SetComplianceScheduleDto } from '../dto/quality-n8.dto';

export interface ComplianceScheduleRow {
  branch_id: string;
  branch_name: string;
  checks_per_week: number;
  is_active: boolean;
  checks_last_7_days: number;
  missing: number;
  last_reminder_on: string | null;
}

export interface ComplianceDueRecipe {
  recipe_id: string;
  recipe_name: string;
  last_checked_at: Date | null;
}

const TICK_MS = 60 * 60 * 1000;

/*
 * N8_MISC / FR-QLT-011 - scheduled compliance checks. A check needs a
 * person with a scale, so the job does not invent measurements: it keeps
 * the weekly TARGET per branch and, once per branch day, raises the
 * compliance_check_due alert when the last 7 days have fewer checks than
 * the target. The alert carries the least recently checked recipes.
 */
@Injectable()
export class ComplianceScheduleService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(ComplianceScheduleService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly database: DatabaseService,
    private readonly alerts: QualityAlertsService,
  ) {}

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => void this.runAll(), TICK_MS);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);

    this.timer = null;
  }

  async list(
    scope: DataScope,
    branchId?: string,
  ): Promise<ComplianceScheduleRow[]> {
    const sc = scopeSql(scope, 's.branch_id');

    return rawRows<ComplianceScheduleRow>(
      this.database.getConnection(),
      `SELECT s.branch_id, b.name AS branch_name, s.checks_per_week, s.is_active,
              (SELECT count(*)::int FROM ${APP}.qlt_recipe_compliance_checks k
                WHERE k.branch_id = s.branch_id AND k.checked_at >= now() - interval '7 days') AS checks_last_7_days,
              GREATEST(s.checks_per_week - (SELECT count(*)::int FROM ${APP}.qlt_recipe_compliance_checks k
                WHERE k.branch_id = s.branch_id AND k.checked_at >= now() - interval '7 days'), 0) AS missing,
              s.last_reminder_on::text AS last_reminder_on
         FROM ${APP}.qlt_compliance_schedules s
         JOIN ${APP}.branches b ON b.id = s.branch_id
        WHERE 1 = 1${branchId ? ' AND s.branch_id = ?' : ''}${sc.sql}
        ORDER BY b.name`,
      [...(branchId ? [branchId] : []), ...sc.bindings],
    );
  }

  async set(
    dto: SetComplianceScheduleDto,
    userId: string,
    scope: DataScope,
  ): Promise<ComplianceScheduleRow[]> {
    assertBranchInScope(scope, dto.branch_id);

    await this.database
      .getConnection()('qlt_compliance_schedules')
      .withSchema(APP)
      .insert({
        branch_id: dto.branch_id,
        checks_per_week: dto.checks_per_week,
        is_active: dto.is_active ?? true,
        updated_by: userId,
        updated_at: new Date(),
      })
      .onConflict('branch_id')
      .merge();

    return this.list(scope, dto.branch_id);
  }

  /* the recipes that have waited longest for a check in this branch */
  async due(
    branchId: string,
    scope: DataScope,
    limit = 10,
  ): Promise<ComplianceDueRecipe[]> {
    assertBranchInScope(scope, branchId);

    return rawRows<ComplianceDueRecipe>(
      this.database.getConnection(),
      `SELECT r.id AS recipe_id, r.name AS recipe_name, max(k.checked_at) AS last_checked_at
         FROM ${APP}.rcp_recipes r
         LEFT JOIN ${APP}.qlt_recipe_compliance_checks k ON k.recipe_id = r.id AND k.branch_id = ?
        WHERE r.status = 'active' AND r.recipe_type = 'menu'
          AND (r.branch_id IS NULL OR r.branch_id = ?)
        GROUP BY r.id, r.name
        ORDER BY max(k.checked_at) ASC NULLS FIRST, r.name
        LIMIT ?`,
      [branchId, branchId, limit],
    );
  }

  /* exposed for tests and the hourly timer; at most one alert per branch per local day */
  async runAll(): Promise<{ raised: number }> {
    if (this.running) return { raised: 0 };

    this.running = true;

    let raised = 0;

    try {
      const knex = this.database.getConnection();
      const schedules = await knex('qlt_compliance_schedules as s')
        .withSchema(APP)
        .join('branches as b', 'b.id', 's.branch_id')
        .where('s.is_active', true)
        .where('s.checks_per_week', '>', 0)
        .select<
          {
            branch_id: string;
            checks_per_week: number;
            timezone_code: string;
            last_reminder_on: string | null;
          }[]
        >(
          's.branch_id',
          's.checks_per_week',
          'b.timezone_code',
          knex.raw('s.last_reminder_on::text AS last_reminder_on'),
        );

      for (const schedule of schedules) {
        const today = localDate(new Date(), schedule.timezone_code);

        if (schedule.last_reminder_on === today) continue;

        const done = await rawRows<{ n: number }>(
          knex,
          `SELECT count(*)::int AS n FROM ${APP}.qlt_recipe_compliance_checks
            WHERE branch_id = ? AND checked_at >= now() - interval '7 days'`,
          [schedule.branch_id],
        );
        const missing = schedule.checks_per_week - (done[0]?.n ?? 0);

        if (missing <= 0) continue;

        const systemScope: DataScope = {
          all_branches: true,
          branch_ids: [],
          excluded_branch_ids: [],
        };
        const recipes = await this.due(
          schedule.branch_id,
          systemScope,
          Math.min(missing, 5),
        );

        await this.alerts.raise(knex, {
          eventType: 'compliance_check_due',
          branchId: schedule.branch_id,
          title: `Recipe compliance: ${missing} check(s) missing this week`,
          message: recipes.map((r) => r.recipe_name).join(', '),
          entityType: 'qlt_compliance_schedule',
          dedupeKey: `compliance-due:${schedule.branch_id}:${today}`,
        });
        await knex('qlt_compliance_schedules')
          .withSchema(APP)
          .where({ branch_id: schedule.branch_id })
          .update({ last_reminder_on: today });

        raised += 1;
      }
    } catch (error) {
      this.logger.error(
        `Compliance schedule job failed: ${(error as Error).message}`,
      );
    } finally {
      this.running = false;
    }

    return { raised };
  }
}
