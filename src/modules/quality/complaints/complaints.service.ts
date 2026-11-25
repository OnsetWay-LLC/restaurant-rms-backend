import { ConflictException, Injectable } from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { QualityAlertsService } from '../alerts/quality-alerts.service';
import { QualityAuditService } from '../common/quality-audit.service';
import { QualitySettingsService } from '../common/quality-settings.service';
import {
  APP,
  notFound,
  pageOf,
  rawRows,
  scopeSql,
  validationError,
} from '../common/quality.util';
import {
  CloseComplaintDto,
  CreateComplaintDto,
  ListComplaintsQueryDto,
} from '../dto/quality.dto';
import { MealsService } from '../meals/meals.service';
import { SodService } from '../sod/sod.service';
import { TraceService } from '../trace/trace.service';
import type { BackwardTrace } from '../trace/trace.service';

export interface Complaint {
  id: string;
  complaint_no: number;
  branch_id: string;
  kind: string;
  order_id: string | null;
  order_line_id: string | null;
  menu_item_id: string | null;
  menu_item_name: string | null;
  customer_id: string | null;
  category: string;
  severity: 'info' | 'warning' | 'critical';
  description: string;
  status: 'open' | 'investigating' | 'resolved';
  resolution_note: string | null;
  compensation_meal_id: string | null;
  created_by: string;
  created_at: Date;
  resolved_by: string | null;
  resolved_at: Date | null;
  self_resolved: boolean;
}

const COMPLAINT_SQL = `
  SELECT c.id, c.complaint_no, c.branch_id, c.kind, c.order_id, c.order_line_id,
         c.menu_item_id, mi.name AS menu_item_name, c.customer_id, c.category, c.severity,
         c.description, c.status, c.resolution_note, c.compensation_meal_id, c.created_by,
         c.created_at, c.resolved_by, c.resolved_at, c.self_resolved
    FROM ${APP}.qlt_complaints c
    LEFT JOIN ${APP}.mnu_items mi ON mi.id = c.menu_item_id`;

/*
 * FR-QLT-010 - quality complaints and returns. A critical complaint cannot
 * be closed without a written corrective action (BR-QLT-15); closing may
 * create a linked courtesy record (FR-QLT-009).
 */
@Injectable()
export class ComplaintsService {
  constructor(
    private readonly database: DatabaseService,
    private readonly alerts: QualityAlertsService,
    private readonly audit: QualityAuditService,
    private readonly settings: QualitySettingsService,
    private readonly meals: MealsService,
    private readonly sod: SodService,
    private readonly trace: TraceService,
  ) {}

  async get(id: string, scope: DataScope): Promise<Complaint> {
    const rows = await rawRows<Complaint>(
      this.database.getConnection(),
      `${COMPLAINT_SQL} WHERE c.id = ?`,
      [id],
    );

    if (rows.length === 0)
      throw notFound('COMPLAINT_NOT_FOUND', 'Complaint was not found.');

    assertBranchInScope(scope, rows[0].branch_id);

    return rows[0];
  }

  async list(
    query: ListComplaintsQueryDto,
    scope: DataScope,
  ): Promise<{ items: Complaint[]; total: number }> {
    const { limit, offset } = pageOf(query.limit, query.offset);
    const conds: string[] = ['1 = 1'];
    const binds: unknown[] = [];
    const sc = scopeSql(scope, 'c.branch_id');

    if (query.branch_id) {
      conds.push('c.branch_id = ?');
      binds.push(query.branch_id);
    }
    if (query.status) {
      conds.push('c.status = ?');
      binds.push(query.status);
    }
    if (query.severity) {
      conds.push('c.severity = ?');
      binds.push(query.severity);
    }
    if (query.menu_item_id) {
      conds.push('c.menu_item_id = ?');
      binds.push(query.menu_item_id);
    }
    if (query.from) {
      conds.push('c.created_at::date >= ?');
      binds.push(query.from);
    }
    if (query.to) {
      conds.push('c.created_at::date <= ?');
      binds.push(query.to);
    }

    const where = `${conds.join(' AND ')}${sc.sql}`;
    const all = [...binds, ...sc.bindings];
    const knex = this.database.getConnection();
    const items = await rawRows<Complaint>(
      knex,
      `${COMPLAINT_SQL} WHERE ${where} ORDER BY c.created_at DESC LIMIT ? OFFSET ?`,
      [...all, limit, offset],
    );
    const total = await rawRows<{ count: string }>(
      knex,
      `SELECT count(*)::text AS count FROM ${APP}.qlt_complaints c WHERE ${where}`,
      all,
    );

    return { items, total: Number(total[0]?.count ?? 0) };
  }

  async create(
    dto: CreateComplaintDto,
    userId: string,
    scope: DataScope,
  ): Promise<Complaint> {
    assertBranchInScope(scope, dto.branch_id);

    const knex = this.database.getConnection();
    let id = '';

    await knex.transaction(async (trx) => {
      let menuItemId = dto.menu_item_id ?? null;
      let customerId = dto.customer_id ?? null;

      if (dto.order_id) {
        const order = await trx('pos_orders')
          .withSchema(APP)
          .where({ id: dto.order_id, branch_id: dto.branch_id })
          .select<{ id: string; customer_id: string | null }[]>(
            'id',
            'customer_id',
          )
          .first();

        if (!order)
          throw validationError('Order was not found in this branch.');

        customerId = customerId ?? order.customer_id;
      }

      if (dto.order_line_id) {
        if (!dto.order_id)
          throw validationError('order_id is required with order_line_id.');

        const line = await trx('pos_order_lines')
          .withSchema(APP)
          .where({ id: dto.order_line_id, order_id: dto.order_id })
          .select<{ item_id: string }[]>('item_id')
          .first();

        if (!line)
          throw validationError('Order line does not belong to this order.');

        menuItemId = menuItemId ?? line.item_id;
      }

      const rows = await trx('qlt_complaints')
        .withSchema(APP)
        .insert({
          branch_id: dto.branch_id,
          kind: dto.kind ?? 'complaint',
          order_id: dto.order_id ?? null,
          order_line_id: dto.order_line_id ?? null,
          menu_item_id: menuItemId,
          customer_id: customerId,
          category: dto.category,
          severity: dto.severity,
          description: dto.description,
          created_by: userId,
        })
        .returning<{ id: string; complaint_no: number }[]>([
          'id',
          'complaint_no',
        ]);

      id = rows[0].id;

      await this.audit.record(trx, {
        entity: 'qlt_complaint',
        entityId: id,
        action: 'create',
        after: { severity: dto.severity, category: dto.category },
        actorUserId: userId,
      });

      if (dto.severity === 'critical') {
        await this.alerts.raise(trx, {
          eventType: 'complaint_critical',
          branchId: dto.branch_id,
          title: `Critical complaint #${rows[0].complaint_no}: ${dto.category}`,
          message: dto.description.slice(0, 300),
          entityType: 'qlt_complaint',
          entityId: id,
          actorUserId: userId,
        });
      }

      if (menuItemId) {
        const settings = await this.settings.get(trx);
        const n = await rawRows<{ n: string }>(
          trx,
          `SELECT count(*)::text AS n FROM ${APP}.qlt_complaints
            WHERE branch_id = ? AND menu_item_id = ?
              AND created_at >= now() - (? * interval '1 day')`,
          [dto.branch_id, menuItemId, settings.complaint_pattern_days],
        );

        if (Number(n[0]?.n ?? 0) >= settings.complaint_pattern_count) {
          await this.alerts.raise(trx, {
            eventType: 'complaint_pattern',
            branchId: dto.branch_id,
            title: `Recurring complaints on one item (${n[0]?.n ?? 0})`,
            message: 'Review the recipe or the supplier of its ingredients.',
            entityType: 'mnu_item',
            entityId: menuItemId,
            dedupeKey: `complaint-pattern:${dto.branch_id}:${menuItemId}`,
          });
        }
      }
    });

    return this.get(id, scope);
  }

  async investigate(
    id: string,
    userId: string,
    scope: DataScope,
  ): Promise<Complaint> {
    const c = await this.get(id, scope);

    if (c.status !== 'open') {
      throw new ConflictException({
        code: 'COMPLAINT_NOT_OPEN',
        message: 'Only an open complaint can move to investigating.',
      });
    }

    const knex = this.database.getConnection();

    await knex('qlt_complaints')
      .withSchema(APP)
      .where({ id })
      .update({ status: 'investigating' });
    await this.audit.record(knex, {
      entity: 'qlt_complaint',
      entityId: id,
      action: 'investigate',
      actorUserId: userId,
    });

    return this.get(id, scope);
  }

  async close(
    id: string,
    dto: CloseComplaintDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<Complaint> {
    const knex = this.database.getConnection();
    const userId = user.claims.sub;

    await knex.transaction(async (trx) => {
      const c = await trx('qlt_complaints')
        .withSchema(APP)
        .where({ id })
        .select<
          {
            id: string;
            branch_id: string;
            status: string;
            severity: string;
            created_by: string;
            order_id: string | null;
          }[]
        >('id', 'branch_id', 'status', 'severity', 'created_by', 'order_id')
        .forUpdate()
        .first();

      if (!c) throw notFound('COMPLAINT_NOT_FOUND', 'Complaint was not found.');

      assertBranchInScope(scope, c.branch_id);

      if (c.status === 'resolved') {
        throw new ConflictException({
          code: 'COMPLAINT_ALREADY_RESOLVED',
          message: 'Complaint is already closed.',
        });
      }

      const note = (dto.resolution_note ?? '').trim();

      /* BR-QLT-15 */
      if (c.severity === 'critical' && note.length < 3) {
        throw validationError('يجب توثيق الإجراء التصحيحي قبل الإغلاق');
      }

      const self = await this.sod.check(
        trx,
        'complaint',
        c.created_by,
        userId,
        c.branch_id,
      );
      let mealId: string | null = null;

      if (dto.compensation) {
        mealId = await this.meals.createInTx(
          trx,
          {
            branch_id: c.branch_id,
            kind: 'complimentary',
            order_id: c.order_id ?? undefined,
            complaint_id: id,
            warehouse_id: dto.compensation.warehouse_id,
            item_id: dto.compensation.item_id,
            qty: dto.compensation.qty,
            notes: `Compensation for complaint ${id}`,
          },
          user,
          scope,
        );
      }

      await trx('qlt_complaints')
        .withSchema(APP)
        .where({ id })
        .update({
          status: 'resolved',
          resolution_note: note.length > 0 ? note : null,
          compensation_meal_id: mealId,
          resolved_by: userId,
          resolved_at: trx.fn.now(),
          self_resolved: self,
        });
      await this.audit.record(trx, {
        entity: 'qlt_complaint',
        entityId: id,
        action: 'close',
        after: { compensation_meal_id: mealId, self_resolved: self },
        reason: note,
        actorUserId: userId,
      });
    });

    return this.get(id, scope);
  }

  /* backward trace from the complaint's order / line (FR-QLT-005) */
  async traceOf(id: string, scope: DataScope): Promise<BackwardTrace> {
    const c = await this.get(id, scope);

    if (!c.order_id)
      throw validationError('The complaint is not linked to an order.');

    return this.trace.backward(
      c.order_id,
      c.order_line_id ?? undefined,
      5,
      scope,
    );
  }
}
