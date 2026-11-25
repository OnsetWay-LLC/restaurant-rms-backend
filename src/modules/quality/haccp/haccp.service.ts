import { ConflictException, Injectable, Logger } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { QualityAlertsService } from '../alerts/quality-alerts.service';
import { QualityAuditService } from '../common/quality-audit.service';
import { QualitySettingsService } from '../common/quality-settings.service';
import {
  APP,
  dec2,
  isUniqueViolation,
  loadBranch,
  notFound,
  pageOf,
  scopeBranches,
  validationError,
} from '../common/quality.util';
import {
  CreateControlPointDto,
  CreateHaccpTemplateDto,
  CreateTemperatureDto,
  ListControlPointsQueryDto,
  ListTemperatureQueryDto,
  UpdateControlPointDto,
  UpdateHaccpTemplateDto,
} from '../dto/quality.dto';

export interface HaccpTemplate {
  id: string;
  branch_id: string;
  name: string;
  interval_minutes: number;
  is_active: boolean;
}

export interface ControlPoint {
  id: string;
  branch_id: string;
  template_id: string | null;
  code: string;
  name: string;
  kind: string;
  min_temp: string | null;
  max_temp: string | null;
  interval_minutes: number | null;
  is_active: boolean;
}

export interface TemperatureLog {
  id: string;
  control_point_id: string;
  control_point_code: string;
  control_point_name: string;
  branch_id: string;
  reading: string;
  status: 'normal' | 'breach';
  source: string;
  notes: string | null;
  corrects_log_id: string | null;
  recorded_by: string | null;
  recorded_by_name: string | null;
  server_received_at: Date;
}

const TEMPLATE_COLUMNS = [
  'id',
  'branch_id',
  'name',
  'interval_minutes',
  'is_active',
];

const POINT_COLUMNS = [
  'id',
  'branch_id',
  'template_id',
  'code',
  'name',
  'kind',
  'min_temp',
  'max_temp',
  'interval_minutes',
  'is_active',
];

/*
 * FR-QLT-007 - HACCP control points and periodic temperature readings.
 * Readings are append-only (DB trigger); a correction is a new reading that
 * points to the original (BR-QLT-11); a reading outside the critical limits
 * is a breach and raises a critical alert at once (BR-QLT-10).
 */
@Injectable()
export class HaccpService {
  private readonly logger = new Logger(HaccpService.name);

  constructor(
    private readonly database: DatabaseService,
    private readonly alerts: QualityAlertsService,
    private readonly audit: QualityAuditService,
    private readonly settings: QualitySettingsService,
  ) {}

  /* ---------------- templates ---------------- */

  async listTemplates(
    branchId: string | undefined,
    scope: DataScope,
  ): Promise<HaccpTemplate[]> {
    const q = this.database
      .getConnection()('qlt_haccp_templates')
      .withSchema(APP)
      .select<HaccpTemplate[]>(TEMPLATE_COLUMNS)
      .orderBy('name');

    scopeBranches(q, 'branch_id', scope);
    if (branchId) void q.where({ branch_id: branchId });

    return q;
  }

  async createTemplate(
    dto: CreateHaccpTemplateDto,
    userId: string,
    scope: DataScope,
  ): Promise<HaccpTemplate> {
    assertBranchInScope(scope, dto.branch_id);

    const knex = this.database.getConnection();

    await loadBranch(knex, dto.branch_id);

    try {
      const rows = await knex('qlt_haccp_templates')
        .withSchema(APP)
        .insert({ ...dto, created_by: userId })
        .returning<HaccpTemplate[]>(TEMPLATE_COLUMNS);

      await this.audit.record(knex, {
        entity: 'qlt_haccp_template',
        entityId: rows[0].id,
        action: 'create',
        after: dto,
        actorUserId: userId,
      });

      return rows[0];
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException({
          code: 'TEMPLATE_NAME_EXISTS',
          message: 'A template with this name exists in the branch.',
        });
      }

      throw error;
    }
  }

  async updateTemplate(
    id: string,
    dto: UpdateHaccpTemplateDto,
    userId: string,
    scope: DataScope,
  ): Promise<HaccpTemplate> {
    const knex = this.database.getConnection();
    const existing = await knex('qlt_haccp_templates')
      .withSchema(APP)
      .where({ id })
      .select<HaccpTemplate[]>(TEMPLATE_COLUMNS)
      .first();

    if (!existing)
      throw notFound('TEMPLATE_NOT_FOUND', 'HACCP template was not found.');

    assertBranchInScope(scope, existing.branch_id);

    const patch: Record<string, unknown> = { updated_at: knex.fn.now() };

    for (const [k, v] of Object.entries(dto)) {
      if (v !== undefined) patch[k] = v;
    }

    const rows = await knex('qlt_haccp_templates')
      .withSchema(APP)
      .where({ id })
      .update(patch)
      .returning<HaccpTemplate[]>(TEMPLATE_COLUMNS);

    await this.audit.record(knex, {
      entity: 'qlt_haccp_template',
      entityId: id,
      action: 'update',
      before: existing,
      after: dto,
      actorUserId: userId,
    });

    return rows[0];
  }

  /* ---------------- control points ---------------- */

  async listPoints(
    query: ListControlPointsQueryDto,
    scope: DataScope,
  ): Promise<ControlPoint[]> {
    const q = this.database
      .getConnection()('qlt_control_points')
      .withSchema(APP)
      .select<ControlPoint[]>(POINT_COLUMNS)
      .orderBy('code');

    scopeBranches(q, 'branch_id', scope);
    if (query.branch_id) void q.where({ branch_id: query.branch_id });
    if (query.active_only === 'true') void q.where({ is_active: true });

    return q;
  }

  async createPoint(
    dto: CreateControlPointDto,
    userId: string,
    scope: DataScope,
  ): Promise<ControlPoint> {
    assertBranchInScope(scope, dto.branch_id);

    const knex = this.database.getConnection();

    await loadBranch(knex, dto.branch_id);
    this.assertLimits(dto.min_temp, dto.max_temp);

    if (dto.template_id)
      await this.assertTemplate(dto.template_id, dto.branch_id);

    try {
      const rows = await knex('qlt_control_points')
        .withSchema(APP)
        .insert({ ...dto, created_by: userId })
        .returning<ControlPoint[]>(POINT_COLUMNS);

      await this.audit.record(knex, {
        entity: 'qlt_control_point',
        entityId: rows[0].id,
        action: 'create',
        after: dto,
        actorUserId: userId,
      });

      return rows[0];
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException({
          code: 'CONTROL_POINT_CODE_EXISTS',
          message: 'A control point with this code exists in the branch.',
        });
      }

      throw error;
    }
  }

  async updatePoint(
    id: string,
    dto: UpdateControlPointDto,
    userId: string,
    scope: DataScope,
  ): Promise<ControlPoint> {
    const knex = this.database.getConnection();
    const existing = await knex('qlt_control_points')
      .withSchema(APP)
      .where({ id })
      .select<ControlPoint[]>(POINT_COLUMNS)
      .first();

    if (!existing)
      throw notFound('CONTROL_POINT_NOT_FOUND', 'Control point was not found.');

    assertBranchInScope(scope, existing.branch_id);

    const min =
      dto.min_temp ??
      (existing.min_temp === null ? undefined : Number(existing.min_temp));
    const max =
      dto.max_temp ??
      (existing.max_temp === null ? undefined : Number(existing.max_temp));

    this.assertLimits(min, max);

    if (dto.template_id)
      await this.assertTemplate(dto.template_id, existing.branch_id);

    const patch: Record<string, unknown> = { updated_at: knex.fn.now() };

    for (const [k, v] of Object.entries(dto)) {
      if (v !== undefined) patch[k] = v;
    }

    const rows = await knex('qlt_control_points')
      .withSchema(APP)
      .where({ id })
      .update(patch)
      .returning<ControlPoint[]>(POINT_COLUMNS);

    await this.audit.record(knex, {
      entity: 'qlt_control_point',
      entityId: id,
      action: 'update',
      before: existing,
      after: dto,
      actorUserId: userId,
    });

    return rows[0];
  }

  private assertLimits(min: number | undefined, max: number | undefined): void {
    if (min === undefined && max === undefined) {
      throw validationError(
        'At least one critical limit (min_temp or max_temp) is required.',
      );
    }

    if (min !== undefined && max !== undefined && min >= max) {
      throw validationError('min_temp must be lower than max_temp.');
    }
  }

  private async assertTemplate(
    templateId: string,
    branchId: string,
  ): Promise<void> {
    const t = await this.database
      .getConnection()('qlt_haccp_templates')
      .withSchema(APP)
      .where({ id: templateId, branch_id: branchId })
      .select<{ id: string }[]>('id')
      .first();

    if (!t) throw validationError('Template does not belong to this branch.');
  }

  /* ---------------- readings ---------------- */

  async record(
    dto: CreateTemperatureDto,
    userId: string,
    scope: DataScope,
  ): Promise<TemperatureLog> {
    const knex = this.database.getConnection();

    if (dto.client_generated_id) {
      const prior = await knex('qlt_temperature_logs')
        .withSchema(APP)
        .where({ client_generated_id: dto.client_generated_id })
        .select<{ id: string }[]>('id')
        .first();

      if (prior) return this.getLog(prior.id, scope);
    }

    let createdId = '';

    await knex.transaction(async (trx) => {
      const point = await trx('qlt_control_points')
        .withSchema(APP)
        .where({ id: dto.control_point_id })
        .select<ControlPoint[]>(POINT_COLUMNS)
        .first();

      if (!point)
        throw notFound(
          'CONTROL_POINT_NOT_FOUND',
          'Control point was not found.',
        );

      assertBranchInScope(scope, point.branch_id);

      if (!point.is_active)
        throw validationError('Control point is not active.');

      if (dto.corrects_log_id) {
        const original = await trx('qlt_temperature_logs')
          .withSchema(APP)
          .where({ id: dto.corrects_log_id })
          .select<{ control_point_id: string }[]>('control_point_id')
          .first();

        if (!original || original.control_point_id !== point.id) {
          throw validationError(
            'corrects_log_id must be a reading of the same control point.',
          );
        }
      }

      const reading = new Decimal(dto.reading);
      const breach =
        (point.max_temp !== null && reading.gt(point.max_temp)) ||
        (point.min_temp !== null && reading.lt(point.min_temp));

      const rows = await trx('qlt_temperature_logs')
        .withSchema(APP)
        .insert({
          control_point_id: point.id,
          branch_id: point.branch_id,
          reading: dec2(reading),
          status: breach ? 'breach' : 'normal',
          source: dto.source ?? 'manual',
          notes: dto.notes ?? null,
          corrects_log_id: dto.corrects_log_id ?? null,
          client_generated_id: dto.client_generated_id ?? null,
          recorded_by: userId,
        })
        .returning<{ id: string }[]>('id');

      createdId = rows[0].id;

      if (breach) {
        await this.alerts.raise(trx, {
          eventType: 'temp_breach',
          branchId: point.branch_id,
          title: `${point.name}: ${dec2(reading)} C outside limits`,
          message: `Limits: ${point.min_temp ?? '-'} .. ${point.max_temp ?? '-'}`,
          entityType: 'qlt_temperature_log',
          entityId: createdId,
          actorUserId: userId,
        });
      }
    });

    return this.getLog(createdId, scope);
  }

  async getLog(id: string, scope: DataScope): Promise<TemperatureLog> {
    const q = this.logQuery().where('t.id', id);

    scopeBranches(q, 't.branch_id', scope);

    const row = await q.first<TemperatureLog | undefined>();

    if (!row)
      throw notFound('READING_NOT_FOUND', 'Temperature reading was not found.');

    return row;
  }

  async listLogs(
    query: ListTemperatureQueryDto,
    scope: DataScope,
  ): Promise<{ items: TemperatureLog[]; total: number }> {
    const { limit, offset } = pageOf(query.limit, query.offset);
    const filtered = (): Knex.QueryBuilder => {
      const base = this.logQuery();

      scopeBranches(base, 't.branch_id', scope);

      if (query.branch_id) void base.where('t.branch_id', query.branch_id);
      if (query.control_point_id)
        void base.where('t.control_point_id', query.control_point_id);
      if (query.status) void base.where('t.status', query.status);
      if (query.from) void base.where('t.server_received_at', '>=', query.from);
      if (query.to) void base.where('t.server_received_at', '<=', query.to);

      return base;
    };
    const total = await filtered()
      .clearSelect()
      .count<{ count: string }[]>('t.id as count')
      .first();

    /* regulators get everything in time order */
    const items = await filtered()
      .orderBy('t.server_received_at', 'asc')
      .limit(limit)
      .offset(offset)
      .select<TemperatureLog[]>();

    return { items, total: Number(total?.count ?? 0) };
  }

  toCsv(items: TemperatureLog[]): string {
    const esc = (v: string | null): string =>
      `"${(v ?? '').replace(/"/g, '""')}"`;
    const lines = [
      'server_received_at,control_point,reading,status,corrects_log_id,recorded_by,notes',
    ];

    for (const r of items) {
      lines.push(
        [
          new Date(r.server_received_at).toISOString(),
          esc(`${r.control_point_code} ${r.control_point_name}`),
          r.reading,
          r.status,
          r.corrects_log_id ?? '',
          esc(r.recorded_by_name),
          esc(r.notes),
        ].join(','),
      );
    }

    return lines.join('\n');
  }

  private logQuery(): Knex.QueryBuilder {
    const knex = this.database.getConnection();

    return knex('qlt_temperature_logs as t')
      .withSchema(APP)
      .join('qlt_control_points as p', 'p.id', 't.control_point_id')
      .leftJoin('sec_users as u', 'u.id', 't.recorded_by')
      .select(
        't.id',
        't.control_point_id',
        'p.code as control_point_code',
        'p.name as control_point_name',
        't.branch_id',
        't.reading',
        't.status',
        't.source',
        't.notes',
        't.corrects_log_id',
        't.recorded_by',
        knex.raw(`u.full_name as recorded_by_name`),
        't.server_received_at',
      );
  }

  /*
   * Job: a control point whose last reading is older than its interval
   * (+ grace) raises one "overdue" warning until a reading arrives.
   */
  async checkOverdue(): Promise<number> {
    const knex = this.database.getConnection();
    const settings = await this.settings.get();
    const result: {
      rows: { id: string; branch_id: string; name: string }[];
    } = await knex.raw(
      `SELECT p.id, p.branch_id, p.name
         FROM ${APP}.qlt_control_points p
         LEFT JOIN ${APP}.qlt_haccp_templates t ON t.id = p.template_id
        WHERE p.is_active
          AND COALESCE(p.interval_minutes, t.interval_minutes) IS NOT NULL
          AND COALESCE(
                (SELECT max(l.server_received_at) FROM ${APP}.qlt_temperature_logs l
                  WHERE l.control_point_id = p.id),
                p.created_at)
              < now() - ((COALESCE(p.interval_minutes, t.interval_minutes) + ?) * interval '1 minute')`,
      [settings.haccp_overdue_grace_minutes],
    );
    let count = 0;

    for (const p of result.rows) {
      try {
        const id = await this.alerts.raise(knex, {
          eventType: 'haccp_overdue',
          branchId: p.branch_id,
          title: `HACCP check overdue: ${p.name}`,
          entityType: 'qlt_control_point',
          entityId: p.id,
          dedupeKey: `haccp-overdue:${p.id}`,
        });

        if (id) count += 1;
      } catch (error) {
        this.logger.error(`Overdue alert failed: ${(error as Error).message}`);
      }
    }

    return count;
  }
}
