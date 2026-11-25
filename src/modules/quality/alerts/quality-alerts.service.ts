import { ConflictException, Injectable, Logger } from '@nestjs/common';

import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { QualityAuditService } from '../common/quality-audit.service';
import {
  APP,
  notFound,
  pageOf,
  scopeBranches,
  SEVERITY_RANK,
} from '../common/quality.util';
import type { Db, Severity } from '../common/quality.util';
import { ListAlertsQueryDto, UpdateAlertRuleDto } from '../dto/quality.dto';

export interface AlertRule {
  id: string;
  event_type: string;
  name_ar: string;
  name_en: string;
  severity: Severity;
  is_enabled: boolean;
  escalate_after_minutes: number | null;
  updated_at: Date;
}

export interface AlertInstance {
  id: string;
  branch_id: string | null;
  event_type: string;
  severity: Severity;
  title: string;
  message: string | null;
  entity_type: string | null;
  entity_id: string | null;
  status: 'open' | 'acknowledged';
  escalation_level: number;
  escalated_at: Date | null;
  next_escalation_at: Date | null;
  acknowledged_by: string | null;
  acknowledged_at: Date | null;
  created_at: Date;
}

export interface RaiseAlertInput {
  eventType: string;
  branchId: string | null;
  title: string;
  message?: string;
  entityType?: string;
  entityId?: string;
  /* same key while the alert is open -> no second alert */
  dedupeKey?: string;
  actorUserId?: string | null;
}

const NOTIFY_TYPE: Record<Severity, string> = {
  critical: 'qlt.alert_critical',
  warning: 'qlt.alert_warning',
  info: 'qlt.alert_info',
};

const ALERT_COLUMNS = [
  'id',
  'branch_id',
  'event_type',
  'severity',
  'title',
  'message',
  'entity_type',
  'entity_id',
  'status',
  'escalation_level',
  'escalated_at',
  'next_escalation_at',
  'acknowledged_by',
  'acknowledged_at',
  'created_at',
];

/*
 * FR-QLT-013 / BR-QLT-18 - one source of quality alerts with the shared
 * info / warning / critical scale and a per-rule escalation time.
 * Every other QLT service calls raise() inside its own transaction; a
 * disabled rule creates nothing and never touches the source record.
 */
@Injectable()
export class QualityAlertsService {
  private readonly logger = new Logger(QualityAlertsService.name);

  constructor(
    private readonly database: DatabaseService,
    private readonly notifications: NotificationsService,
    private readonly audit: QualityAuditService,
  ) {}

  /* returns the alert id, or null when the rule is missing / disabled */
  async raise(db: Db, input: RaiseAlertInput): Promise<string | null> {
    const rule = await db('qlt_alert_rules')
      .withSchema(APP)
      .where({ event_type: input.eventType })
      .select<AlertRule[]>(
        'id',
        'event_type',
        'name_ar',
        'name_en',
        'severity',
        'is_enabled',
        'escalate_after_minutes',
        'updated_at',
      )
      .first();

    if (!rule || !rule.is_enabled) return null;

    if (input.dedupeKey) {
      const open = await db('qlt_alert_instances')
        .withSchema(APP)
        .where({ dedupe_key: input.dedupeKey, status: 'open' })
        .select<{ id: string }[]>('id')
        .first();

      if (open) return open.id;
    }

    const escalates =
      rule.escalate_after_minutes !== null && rule.severity !== 'info';

    const inserted = await db('qlt_alert_instances')
      .withSchema(APP)
      .insert({
        branch_id: input.branchId,
        event_type: input.eventType,
        severity: rule.severity,
        title: input.title.slice(0, 200),
        message: input.message ?? null,
        entity_type: input.entityType ?? null,
        entity_id: input.entityId ?? null,
        dedupe_key: input.dedupeKey ?? null,
        next_escalation_at: escalates
          ? db.raw(`now() + (? * interval '1 minute')`, [
              rule.escalate_after_minutes,
            ])
          : null,
      })
      .returning<{ id: string }[]>('id');
    const alertId = inserted[0].id;

    await this.notifications.notify(db, {
      type: NOTIFY_TYPE[rule.severity],
      params: {
        alert_id: alertId,
        event_type: input.eventType,
        title: input.title,
        message: input.message ?? null,
      },
      entity: { kind: 'qlt_alert', id: alertId, label: input.title },
      branchId: input.branchId,
      actorUserId: input.actorUserId ?? null,
      recipients: {
        permissions: [
          { code: 'qlt.alert.acknowledge', branchId: input.branchId },
        ],
      },
      dedupeKey: `qlt-alert:${alertId}`,
    });

    return alertId;
  }

  async list(
    query: ListAlertsQueryDto,
    scope: DataScope,
  ): Promise<{ items: AlertInstance[]; total: number }> {
    const { limit, offset } = pageOf(query.limit, query.offset);
    const knex = this.database.getConnection();

    const base = knex('qlt_alert_instances').withSchema(APP);

    scopeBranches(base, 'branch_id', scope);

    if (query.branch_id) void base.where({ branch_id: query.branch_id });
    void base.where({ status: query.status ?? 'open' });
    if (query.severity) void base.where({ severity: query.severity });
    if (query.event_type) void base.where({ event_type: query.event_type });

    const total = await base
      .clone()
      .count<{ count: string }[]>('id as count')
      .first();

    /* severity first, then newest first */
    const items = await base
      .clone()
      .select<AlertInstance[]>(ALERT_COLUMNS)
      .orderByRaw(
        `CASE severity WHEN 'critical' THEN 3 WHEN 'warning' THEN 2 ELSE 1 END DESC`,
      )
      .orderBy('created_at', 'desc')
      .limit(limit)
      .offset(offset);

    return { items, total: Number(total?.count ?? 0) };
  }

  async acknowledge(
    id: string,
    actorUserId: string,
    scope: DataScope,
  ): Promise<AlertInstance> {
    const knex = this.database.getConnection();

    await knex.transaction(async (trx) => {
      const q = trx('qlt_alert_instances').withSchema(APP).where({ id });

      scopeBranches(q, 'branch_id', scope);

      const alert = await q
        .select<AlertInstance[]>(ALERT_COLUMNS)
        .forUpdate()
        .first();

      if (!alert) {
        throw notFound('ALERT_NOT_FOUND', 'Alert was not found.');
      }

      if (alert.status === 'acknowledged') {
        throw new ConflictException({
          code: 'ALERT_ALREADY_ACKNOWLEDGED',
          message: 'Alert is already acknowledged.',
        });
      }

      await trx('qlt_alert_instances').withSchema(APP).where({ id }).update({
        status: 'acknowledged',
        acknowledged_by: actorUserId,
        acknowledged_at: trx.fn.now(),
        next_escalation_at: null,
      });

      await this.notifications.resolve(trx, { kind: 'qlt_alert', id });

      await this.audit.record(trx, {
        entity: 'qlt_alert',
        entityId: id,
        action: 'acknowledge',
        before: { status: alert.status },
        after: { status: 'acknowledged' },
        actorUserId,
      });
    });

    return this.get(id);
  }

  async get(id: string): Promise<AlertInstance> {
    const row = await this.database
      .getConnection()('qlt_alert_instances')
      .withSchema(APP)
      .where({ id })
      .select<AlertInstance[]>(ALERT_COLUMNS)
      .first();

    if (!row) throw notFound('ALERT_NOT_FOUND', 'Alert was not found.');

    return row;
  }

  async listRules(): Promise<AlertRule[]> {
    return this.database
      .getConnection()('qlt_alert_rules')
      .withSchema(APP)
      .select<AlertRule[]>(
        'id',
        'event_type',
        'name_ar',
        'name_en',
        'severity',
        'is_enabled',
        'escalate_after_minutes',
        'updated_at',
      )
      .orderBy('event_type');
  }

  async updateRule(
    id: string,
    dto: UpdateAlertRuleDto,
    actorUserId: string,
  ): Promise<AlertRule> {
    const knex = this.database.getConnection();

    await knex.transaction(async (trx) => {
      const rule = await trx('qlt_alert_rules')
        .withSchema(APP)
        .where({ id })
        .select<AlertRule[]>(
          'id',
          'event_type',
          'name_ar',
          'name_en',
          'severity',
          'is_enabled',
          'escalate_after_minutes',
          'updated_at',
        )
        .forUpdate()
        .first();

      if (!rule) throw notFound('RULE_NOT_FOUND', 'Alert rule was not found.');

      const patch: Record<string, unknown> = {
        updated_by: actorUserId,
        updated_at: trx.fn.now(),
      };

      if (dto.is_enabled !== undefined) patch.is_enabled = dto.is_enabled;
      if (dto.severity !== undefined) patch.severity = dto.severity;
      if (dto.escalate_after_minutes !== undefined) {
        patch.escalate_after_minutes = dto.escalate_after_minutes;
      }

      await trx('qlt_alert_rules').withSchema(APP).where({ id }).update(patch);

      await this.audit.record(trx, {
        entity: 'qlt_alert_rule',
        entityId: id,
        action: 'update',
        before: rule,
        after: dto,
        actorUserId,
      });
    });

    const rules = await this.listRules();

    return rules.find((r) => r.id === id) as AlertRule;
  }

  /*
   * Job: an open alert nobody acknowledged within its time goes up one
   * level (restaurant-wide holders of qlt.alert.configure); the original
   * alert stays open.
   */
  async escalateDue(): Promise<number> {
    const knex = this.database.getConnection();
    const due = await knex('qlt_alert_instances')
      .withSchema(APP)
      .where({ status: 'open' })
      .whereNull('escalated_at')
      .whereNotNull('next_escalation_at')
      .andWhere('next_escalation_at', '<=', knex.fn.now())
      .select<AlertInstance[]>(ALERT_COLUMNS)
      .limit(100);

    let count = 0;

    for (const alert of due) {
      try {
        await knex.transaction(async (trx) => {
          const updated = await trx('qlt_alert_instances')
            .withSchema(APP)
            .where({ id: alert.id, status: 'open' })
            .whereNull('escalated_at')
            .update({
              escalation_level: 1,
              escalated_at: trx.fn.now(),
              next_escalation_at: null,
            });

          if (updated === 0) return;

          await this.notifications.notify(trx, {
            type: NOTIFY_TYPE[alert.severity],
            params: {
              alert_id: alert.id,
              event_type: alert.event_type,
              title: alert.title,
              message: alert.message,
              escalated: true,
            },
            entity: { kind: 'qlt_alert', id: alert.id, label: alert.title },
            branchId: null,
            recipients: {
              permissions: [{ code: 'qlt.alert.configure', branchId: null }],
            },
            dedupeKey: `qlt-alert-esc:${alert.id}`,
          });

          await this.audit.record(trx, {
            entity: 'qlt_alert',
            entityId: alert.id,
            action: 'escalate',
            after: { escalation_level: 1 },
            actorUserId: null,
          });
          count += 1;
        });
      } catch (error) {
        this.logger.error(
          `Escalation of ${alert.id} failed: ${(error as Error).message}`,
        );
      }
    }

    return count;
  }

  severityRank(severity: Severity): number {
    return SEVERITY_RANK[severity];
  }
}
