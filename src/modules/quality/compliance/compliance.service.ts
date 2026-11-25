import { Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';

import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { QualityAlertsService } from '../alerts/quality-alerts.service';
import { QualityAuditService } from '../common/quality-audit.service';
import { QualitySettingsService } from '../common/quality-settings.service';
import {
  APP,
  dec2,
  dec4,
  notFound,
  pageOf,
  rawRows,
  scopeSql,
  validationError,
} from '../common/quality.util';
import {
  ComplianceIndexQueryDto,
  CreateComplianceCheckDto,
  ListComplianceQueryDto,
} from '../dto/quality.dto';

export interface ComplianceCheck {
  id: string;
  branch_id: string;
  recipe_id: string;
  recipe_name: string;
  recipe_version_id: string;
  version_no: number;
  cook_employee_id: string | null;
  check_type: string;
  lines: ComplianceLine[];
  weight_score: string | null;
  appearance_score: string | null;
  steps_score: string | null;
  score: string;
  notes: string | null;
  checked_by: string;
  checked_at: Date;
}

export interface ComplianceLine {
  inventory_item_id: string;
  expected_qty: string;
  actual_qty: string;
  tolerance_qty: string;
  deviation_qty: string;
  line_score: string;
}

export interface ComplianceIndex {
  checks: number;
  average_score: string | null;
  by_recipe_version: {
    recipe_id: string;
    recipe_name: string;
    recipe_version_id: string;
    version_no: number;
    checks: number;
    average_score: string;
  }[];
  by_cook: {
    cook_employee_id: string;
    cook_name: string;
    checks: number;
    average_score: string;
  }[];
}

const CHECK_SQL = `
  SELECT k.id, k.branch_id, k.recipe_id, r.name AS recipe_name, k.recipe_version_id,
         v.version_no, k.cook_employee_id, k.check_type, k.lines, k.weight_score,
         k.appearance_score, k.steps_score, k.score, k.notes, k.checked_by, k.checked_at
    FROM ${APP}.qlt_recipe_compliance_checks k
    JOIN ${APP}.rcp_recipes r ON r.id = k.recipe_id
    JOIN ${APP}.rcp_recipe_versions v ON v.id = k.recipe_version_id`;

/*
 * FR-QLT-011 - recipe compliance. Every check stores the recipe_version_id
 * that was current at check time (BR-QLT-16), so changing the recipe later
 * never rewrites history.
 */
@Injectable()
export class ComplianceService {
  constructor(
    private readonly database: DatabaseService,
    private readonly alerts: QualityAlertsService,
    private readonly audit: QualityAuditService,
    private readonly settings: QualitySettingsService,
  ) {}

  async create(
    dto: CreateComplianceCheckDto,
    userId: string,
    scope: DataScope,
  ): Promise<ComplianceCheck> {
    assertBranchInScope(scope, dto.branch_id);

    const knex = this.database.getConnection();
    let id = '';

    await knex.transaction(async (trx) => {
      const recipe = await trx('rcp_recipes')
        .withSchema(APP)
        .where({ id: dto.recipe_id })
        .select<
          {
            id: string;
            name: string;
            branch_id: string | null;
            status: string;
            current_version_id: string | null;
          }[]
        >('id', 'name', 'branch_id', 'status', 'current_version_id')
        .first();

      if (!recipe) throw notFound('RECIPE_NOT_FOUND', 'Recipe was not found.');

      if (recipe.branch_id !== null && recipe.branch_id !== dto.branch_id) {
        throw validationError('The recipe belongs to another branch.');
      }

      const ingredients = recipe.current_version_id
        ? await trx('rcp_recipe_ingredients')
            .withSchema(APP)
            .where({
              version_id: recipe.current_version_id,
              is_optional: false,
            })
            .select<{ inventory_item_id: string; base_qty: string }[]>(
              'inventory_item_id',
              'base_qty',
            )
        : [];

      if (
        recipe.status !== 'active' ||
        !recipe.current_version_id ||
        ingredients.length === 0
      ) {
        throw validationError('الوصفة غير مكتملة للفحص');
      }

      const version = await trx('rcp_recipe_versions')
        .withSchema(APP)
        .where({ id: recipe.current_version_id })
        .select<{ yield_qty: string }[]>('yield_qty')
        .first();
      const yieldQty = new Decimal(version?.yield_qty ?? '1');
      const settings = await this.settings.get(trx);
      const tolPct = new Decimal(settings.compliance_default_tolerance_pct);
      const base = new Map(
        ingredients.map((i) => [
          i.inventory_item_id,
          new Decimal(i.base_qty).div(yieldQty),
        ]),
      );

      if (dto.cook_employee_id) {
        const cook = await trx('hr_employees')
          .withSchema(APP)
          .where({ id: dto.cook_employee_id })
          .select<{ id: string }[]>('id')
          .first();

        if (!cook) throw validationError('Cook employee was not found.');
      }

      const lines: ComplianceLine[] = [];

      for (const l of dto.lines ?? []) {
        const standard = base.get(l.inventory_item_id);

        if (!standard) {
          throw validationError(
            'A checked ingredient is not part of the current recipe version.',
          );
        }

        const expected =
          l.expected_qty !== undefined ? new Decimal(l.expected_qty) : standard;
        const tolerance =
          l.tolerance_qty !== undefined
            ? new Decimal(l.tolerance_qty)
            : expected.mul(tolPct).div(100);
        const actual = new Decimal(l.actual_qty);
        const dev = actual.minus(expected);
        let lineScore = new Decimal(100);

        if (dev.abs().gt(tolerance)) {
          lineScore = expected.isZero()
            ? new Decimal(0)
            : Decimal.max(
                0,
                new Decimal(100).minus(
                  dev.abs().minus(tolerance).div(expected).mul(100),
                ),
              );
        }

        lines.push({
          inventory_item_id: l.inventory_item_id,
          expected_qty: dec4(expected),
          actual_qty: dec4(actual),
          tolerance_qty: dec4(tolerance),
          deviation_qty: dec4(dev),
          line_score: dec2(lineScore),
        });
      }

      const parts: Decimal[] = [];
      let weightScore: Decimal | null = null;

      if (lines.length > 0) {
        weightScore = lines
          .reduce((s, l) => s.plus(l.line_score), new Decimal(0))
          .div(lines.length);
        parts.push(weightScore);
      }

      if (dto.appearance_score !== undefined)
        parts.push(new Decimal(dto.appearance_score));
      if (dto.steps_score !== undefined)
        parts.push(new Decimal(dto.steps_score));

      if (parts.length === 0) {
        throw validationError(
          'Send ingredient lines, appearance_score or steps_score.',
        );
      }

      const score = parts
        .reduce((s, p) => s.plus(p), new Decimal(0))
        .div(parts.length);
      const rows = await trx('qlt_recipe_compliance_checks')
        .withSchema(APP)
        .insert({
          branch_id: dto.branch_id,
          recipe_id: recipe.id,
          recipe_version_id: recipe.current_version_id,
          cook_employee_id: dto.cook_employee_id ?? null,
          check_type: dto.check_type ?? 'random',
          lines: JSON.stringify(lines),
          weight_score: weightScore ? dec2(weightScore) : null,
          appearance_score:
            dto.appearance_score !== undefined
              ? dec2(dto.appearance_score)
              : null,
          steps_score:
            dto.steps_score !== undefined ? dec2(dto.steps_score) : null,
          score: dec2(score),
          notes: dto.notes ?? null,
          checked_by: userId,
        })
        .returning<{ id: string }[]>('id');

      id = rows[0].id;

      await this.audit.record(trx, {
        entity: 'qlt_recipe_compliance',
        entityId: id,
        action: 'create',
        after: {
          score: dec2(score),
          recipe_version_id: recipe.current_version_id,
        },
        actorUserId: userId,
      });

      /* last N checks of this recipe in this branch below the threshold */
      const recent = await rawRows<{ n: string; avg: string | null }>(
        trx,
        `SELECT count(*)::text AS n, avg(score)::text AS avg FROM (
           SELECT score FROM ${APP}.qlt_recipe_compliance_checks
            WHERE recipe_id = ? AND branch_id = ?
            ORDER BY checked_at DESC LIMIT ?) t`,
        [recipe.id, dto.branch_id, settings.compliance_alert_window],
      );

      if (
        Number(recent[0]?.n ?? 0) >= settings.compliance_alert_window &&
        new Decimal(recent[0]?.avg ?? '100').lt(
          settings.compliance_alert_threshold,
        )
      ) {
        await this.alerts.raise(trx, {
          eventType: 'compliance_low',
          branchId: dto.branch_id,
          title: `Low recipe compliance: ${recipe.name}`,
          message: `Average ${dec2(recent[0]?.avg ?? '0')} over the last ${settings.compliance_alert_window} checks. Review cook training or the recipe itself.`,
          entityType: 'rcp_recipe',
          entityId: recipe.id,
          dedupeKey: `compliance-low:${dto.branch_id}:${recipe.id}`,
          actorUserId: userId,
        });
      }
    });

    return this.get(id, scope);
  }

  async get(id: string, scope: DataScope): Promise<ComplianceCheck> {
    const rows = await rawRows<ComplianceCheck>(
      this.database.getConnection(),
      `${CHECK_SQL} WHERE k.id = ?`,
      [id],
    );

    if (rows.length === 0)
      throw notFound('CHECK_NOT_FOUND', 'Compliance check was not found.');

    assertBranchInScope(scope, rows[0].branch_id);

    return rows[0];
  }

  async list(
    query: ListComplianceQueryDto,
    scope: DataScope,
  ): Promise<{ items: ComplianceCheck[] }> {
    const { limit, offset } = pageOf(query.limit, query.offset);
    const conds: string[] = ['1 = 1'];
    const binds: unknown[] = [];
    const sc = scopeSql(scope, 'k.branch_id');

    if (query.branch_id) {
      conds.push('k.branch_id = ?');
      binds.push(query.branch_id);
    }
    if (query.recipe_id) {
      conds.push('k.recipe_id = ?');
      binds.push(query.recipe_id);
    }

    const items = await rawRows<ComplianceCheck>(
      this.database.getConnection(),
      `${CHECK_SQL} WHERE ${conds.join(' AND ')}${sc.sql} ORDER BY k.checked_at DESC LIMIT ? OFFSET ?`,
      [...binds, ...sc.bindings, limit, offset],
    );

    return { items };
  }

  async index(
    query: ComplianceIndexQueryDto,
    scope: DataScope,
  ): Promise<ComplianceIndex> {
    const conds: string[] = ['1 = 1'];
    const binds: unknown[] = [];
    const sc = scopeSql(scope, 'k.branch_id');

    if (query.branch_id) {
      conds.push('k.branch_id = ?');
      binds.push(query.branch_id);
    }
    if (query.recipe_id) {
      conds.push('k.recipe_id = ?');
      binds.push(query.recipe_id);
    }
    if (query.cook_employee_id) {
      conds.push('k.cook_employee_id = ?');
      binds.push(query.cook_employee_id);
    }
    if (query.from) {
      conds.push('k.checked_at::date >= ?');
      binds.push(query.from);
    }
    if (query.to) {
      conds.push('k.checked_at::date <= ?');
      binds.push(query.to);
    }

    const where = `${conds.join(' AND ')}${sc.sql}`;
    const all = [...binds, ...sc.bindings];
    const knex = this.database.getConnection();
    const total = await rawRows<{ n: string; avg: string | null }>(
      knex,
      `SELECT count(*)::text AS n, round(avg(k.score), 2)::text AS avg
         FROM ${APP}.qlt_recipe_compliance_checks k WHERE ${where}`,
      all,
    );
    const byVersion = await rawRows<
      ComplianceIndex['by_recipe_version'][number]
    >(
      knex,
      `SELECT k.recipe_id, r.name AS recipe_name, k.recipe_version_id, v.version_no,
              count(*)::int AS checks, round(avg(k.score), 2)::text AS average_score
         FROM ${APP}.qlt_recipe_compliance_checks k
         JOIN ${APP}.rcp_recipes r ON r.id = k.recipe_id
         JOIN ${APP}.rcp_recipe_versions v ON v.id = k.recipe_version_id
        WHERE ${where}
        GROUP BY k.recipe_id, r.name, k.recipe_version_id, v.version_no
        ORDER BY r.name, v.version_no`,
      all,
    );
    const byCook = await rawRows<ComplianceIndex['by_cook'][number]>(
      knex,
      `SELECT k.cook_employee_id, e.full_name AS cook_name, count(*)::int AS checks,
              round(avg(k.score), 2)::text AS average_score
         FROM ${APP}.qlt_recipe_compliance_checks k
         JOIN ${APP}.hr_employees e ON e.id = k.cook_employee_id
        WHERE ${where}
        GROUP BY k.cook_employee_id, e.full_name
        ORDER BY e.full_name`,
      all,
    );

    return {
      checks: Number(total[0]?.n ?? 0),
      average_score: total[0]?.avg ?? null,
      by_recipe_version: byVersion,
      by_cook: byCook,
    };
  }
}
