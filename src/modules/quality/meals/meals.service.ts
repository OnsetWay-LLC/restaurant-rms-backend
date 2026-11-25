import { randomUUID } from 'node:crypto';

import { ConflictException, Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { StockMovementsService } from '../../inventory/stock-movements/stock-movements.service';
import { CreateStockMovementDto } from '../../inventory/stock-movements/dto/create-stock-movement.dto';
import { NotificationsService } from '../../notifications/notifications.service';
import { QualityAlertsService } from '../alerts/quality-alerts.service';
import { QualityAuditService } from '../common/quality-audit.service';
import {
  APP,
  dec4,
  isUniqueViolation,
  loadBranch,
  localDate,
  monthEnd,
  monthStart,
  notFound,
  pageOf,
  rawRows,
  scopeSql,
  validationError,
} from '../common/quality.util';
import {
  CreateMealDto,
  ListMealsQueryDto,
  MealReportQueryDto,
  SetMealLimitDto,
} from '../dto/quality.dto';
import { SodService } from '../sod/sod.service';

export interface StaffMeal {
  id: string;
  branch_id: string;
  business_date: string;
  kind: string;
  employee_id: string | null;
  employee_name: string | null;
  order_id: string | null;
  complaint_id: string | null;
  warehouse_id: string;
  item_id: string;
  item_name: string;
  qty: string;
  uom_id: string;
  estimated_cost: string;
  cost_value: string | null;
  status: 'pending_approval' | 'approved' | 'rejected' | 'voided';
  pending_reason: string | null;
  notes: string | null;
  created_by: string;
  created_at: Date;
  approved_by: string | null;
  approved_at: Date | null;
  self_approved: boolean;
  reject_reason: string | null;
  void_reason: string | null;
}

export interface MealLimit {
  id: string;
  kind: string;
  employee_id: string | null;
  daily_max_count: number;
  monthly_max_value: string;
}

export interface MealReportRow {
  kind: string;
  registered_by: string;
  registered_by_name: string;
  records: number;
  total_value: string;
}

const NIL_UUID = '00000000-0000-0000-0000-000000000000';

const MEAL_SQL = `
  SELECT m.id, m.branch_id, m.business_date::text AS business_date, m.kind, m.employee_id,
         e.full_name AS employee_name, m.order_id, m.complaint_id, m.warehouse_id, m.item_id,
         i.name AS item_name, m.qty, m.uom_id, m.estimated_cost, m.cost_value, m.status,
         m.pending_reason, m.notes, m.created_by, m.created_at, m.approved_by,
         m.approved_at, m.self_approved, m.reject_reason, m.void_reason
    FROM ${APP}.qlt_staff_meals m
    JOIN ${APP}.inv_items i ON i.id = m.item_id
    LEFT JOIN ${APP}.hr_employees e ON e.id = m.employee_id`;

/*
 * FR-QLT-009 - staff meals / hospitality / courtesies. The value comes from
 * the item cost; daily count and monthly value limits per person (BR-QLT-13);
 * above a limit the record is pending_approval and the stock is untouched
 * until a manager approves (never the creator, BR-QLT-14).
 */
@Injectable()
export class MealsService {
  constructor(
    private readonly database: DatabaseService,
    private readonly stock: StockMovementsService,
    private readonly alerts: QualityAlertsService,
    private readonly sod: SodService,
    private readonly audit: QualityAuditService,
    private readonly notifications: NotificationsService,
  ) {}

  async get(
    id: string,
    scope: DataScope,
    db?: Knex | Knex.Transaction,
  ): Promise<StaffMeal> {
    const rows = await rawRows<StaffMeal>(
      db ?? this.database.getConnection(),
      `${MEAL_SQL} WHERE m.id = ?`,
      [id],
    );

    if (rows.length === 0)
      throw notFound('STAFF_MEAL_NOT_FOUND', 'Record was not found.');

    assertBranchInScope(scope, rows[0].branch_id);

    return rows[0];
  }

  async list(
    query: ListMealsQueryDto,
    scope: DataScope,
  ): Promise<{ items: StaffMeal[]; total: number }> {
    const { limit, offset } = pageOf(query.limit, query.offset);
    const knex = this.database.getConnection();
    const conds: string[] = ['1 = 1'];
    const binds: unknown[] = [];
    const sc = scopeSql(scope, 'm.branch_id');

    if (query.branch_id) {
      conds.push('m.branch_id = ?');
      binds.push(query.branch_id);
    }
    if (query.kind) {
      conds.push('m.kind = ?');
      binds.push(query.kind);
    }
    if (query.status) {
      conds.push('m.status = ?');
      binds.push(query.status);
    }
    if (query.employee_id) {
      conds.push('m.employee_id = ?');
      binds.push(query.employee_id);
    }
    if (query.from) {
      conds.push('m.business_date >= ?');
      binds.push(query.from);
    }
    if (query.to) {
      conds.push('m.business_date <= ?');
      binds.push(query.to);
    }

    const where = `${conds.join(' AND ')}${sc.sql}`;
    const all = [...binds, ...sc.bindings];
    const items = await rawRows<StaffMeal>(
      knex,
      `${MEAL_SQL} WHERE ${where} ORDER BY m.created_at DESC LIMIT ? OFFSET ?`,
      [...all, limit, offset],
    );
    const total = await rawRows<{ count: string }>(
      knex,
      `SELECT count(*)::text AS count FROM ${APP}.qlt_staff_meals m WHERE ${where}`,
      all,
    );

    return { items, total: Number(total[0]?.count ?? 0) };
  }

  async create(
    dto: CreateMealDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<StaffMeal> {
    assertBranchInScope(scope, dto.branch_id);

    const knex = this.database.getConnection();

    if (dto.client_generated_id) {
      const prior = await knex('qlt_staff_meals')
        .withSchema(APP)
        .where({ client_generated_id: dto.client_generated_id })
        .select<{ id: string }[]>('id')
        .first();

      if (prior) return this.get(prior.id, scope);
    }

    let id = '';

    try {
      await knex.transaction(async (trx) => {
        id = await this.createInTx(trx, dto, user, scope);
      });
    } catch (error) {
      if (
        dto.client_generated_id &&
        isUniqueViolation(error, 'ux_qlt_meals_client')
      ) {
        const prior = await knex('qlt_staff_meals')
          .withSchema(APP)
          .where({ client_generated_id: dto.client_generated_id })
          .select<{ id: string }[]>('id')
          .first();

        if (prior) return this.get(prior.id, scope);
      }

      throw error;
    }

    return this.get(id, scope);
  }

  /* also used by the complaint flow (compensation) inside its transaction */
  async createInTx(
    trx: Knex.Transaction,
    dto: CreateMealDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
    dishGroupId?: string,
  ): Promise<string> {
    const userId = user.claims.sub;
    const branch = await loadBranch(trx, dto.branch_id);

    if (dto.kind === 'staff_meal' && !dto.employee_id) {
      throw validationError('employee_id is required for a staff meal.');
    }

    if (dto.employee_id) {
      const emp = await trx('hr_employees')
        .withSchema(APP)
        .where({ id: dto.employee_id })
        .select<{ employment_status: string }[]>('employment_status')
        .first();

      if (!emp) throw validationError('Employee was not found.');

      if (emp.employment_status !== 'active') {
        throw validationError(
          'The employee is not active (terminated or on leave).',
        );
      }
    }

    const item = await trx('inv_items')
      .withSchema(APP)
      .where({ id: dto.item_id, status: 'active' })
      .select<{ id: string; base_uom_id: string; moving_avg_cost: string }[]>(
        'id',
        'base_uom_id',
        'moving_avg_cost',
      )
      .first();

    if (!item) throw validationError('Item was not found or is archived.');

    const wh = await trx('warehouses')
      .withSchema(APP)
      .where({ id: dto.warehouse_id })
      .select<{ branch_id: string | null }[]>('branch_id')
      .first();

    if (!wh || wh.branch_id !== dto.branch_id) {
      throw validationError('Warehouse does not belong to this branch.');
    }

    if (dto.order_id) {
      const o = await trx('pos_orders')
        .withSchema(APP)
        .where({ id: dto.order_id, branch_id: dto.branch_id })
        .select<{ id: string }[]>('id')
        .first();

      if (!o) throw validationError('Order was not found in this branch.');
    }

    const qty = new Decimal(dto.qty);
    const estimated = qty.mul(item.moving_avg_cost);
    const businessDate = localDate(new Date(), branch.timezone_code);
    const pendingReason = await this.limitCheck(
      trx,
      dto,
      userId,
      businessDate,
      estimated,
      dishGroupId,
    );
    const id = randomUUID();

    await trx('qlt_staff_meals')
      .withSchema(APP)
      .insert({
        id,
        branch_id: dto.branch_id,
        business_date: businessDate,
        kind: dto.kind,
        employee_id: dto.employee_id ?? null,
        order_id: dto.order_id ?? null,
        complaint_id: dto.complaint_id ?? null,
        dish_group_id: dishGroupId ?? null,
        warehouse_id: dto.warehouse_id,
        item_id: dto.item_id,
        qty: dec4(qty),
        uom_id: item.base_uom_id,
        estimated_cost: dec4(estimated),
        status: pendingReason ? 'pending_approval' : 'approved',
        pending_reason: pendingReason,
        notes: dto.notes ?? null,
        client_generated_id: dto.client_generated_id ?? null,
        created_by: userId,
        approved_at: pendingReason ? null : trx.fn.now(),
      });

    if (pendingReason) {
      await this.alerts.raise(trx, {
        eventType: 'staff_meal_pending',
        branchId: dto.branch_id,
        title: `${dto.kind} awaits approval (${pendingReason})`,
        entityType: 'qlt_staff_meal',
        entityId: id,
        actorUserId: userId,
      });
      await this.notifications.notify(trx, {
        type: 'qlt.approval_pending',
        params: { kind: 'staff_meal', reason: pendingReason },
        entity: { kind: 'qlt_staff_meal', id },
        branchId: dto.branch_id,
        actorUserId: userId,
        recipients: {
          permissions: [
            { code: 'qlt.staff_meal.approve', branchId: dto.branch_id },
          ],
        },
        excludeUserIds: [userId],
        dedupeKey: `qlt-meal-pending:${id}`,
      });
    } else {
      await this.postStock(trx, id, user, scope);
    }

    await this.audit.record(trx, {
      entity: 'qlt_staff_meal',
      entityId: id,
      action: pendingReason ? 'create_pending' : 'create',
      after: {
        kind: dto.kind,
        qty: dec4(qty),
        estimated_cost: dec4(estimated),
      },
      actorUserId: userId,
    });

    return id;
  }

  async approve(
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<StaffMeal> {
    const knex = this.database.getConnection();
    const userId = user.claims.sub;

    await knex.transaction(async (trx) => {
      const meal = await this.lock(trx, id, scope);

      if (meal.status !== 'pending_approval') {
        throw new ConflictException({
          code: 'MEAL_NOT_PENDING',
          message: 'Only a pending record can be approved.',
        });
      }

      const self = await this.sod.check(
        trx,
        'staff_meal',
        meal.created_by,
        userId,
        meal.branch_id,
      );

      await this.postStock(trx, id, user, scope);
      await trx('qlt_staff_meals').withSchema(APP).where({ id }).update({
        status: 'approved',
        approved_by: userId,
        approved_at: trx.fn.now(),
        self_approved: self,
      });
      await this.audit.record(trx, {
        entity: 'qlt_staff_meal',
        entityId: id,
        action: 'approve',
        after: { self_approved: self },
        actorUserId: userId,
      });
      await this.notifications.resolve(trx, { kind: 'qlt_staff_meal', id });
      await this.notifications.notify(trx, {
        type: 'qlt.approval_result',
        params: { kind: 'staff_meal', result: 'approved' },
        entity: { kind: 'qlt_staff_meal', id },
        branchId: meal.branch_id,
        actorUserId: userId,
        recipients: { userIds: [meal.created_by] },
      });
    });

    return this.get(id, scope);
  }

  async reject(
    id: string,
    reason: string,
    userId: string,
    scope: DataScope,
  ): Promise<StaffMeal> {
    const knex = this.database.getConnection();

    await knex.transaction(async (trx) => {
      const meal = await this.lock(trx, id, scope);

      if (meal.status !== 'pending_approval') {
        throw new ConflictException({
          code: 'MEAL_NOT_PENDING',
          message: 'Only a pending record can be rejected.',
        });
      }

      await this.sod.check(
        trx,
        'staff_meal',
        meal.created_by,
        userId,
        meal.branch_id,
      );
      await trx('qlt_staff_meals').withSchema(APP).where({ id }).update({
        status: 'rejected',
        rejected_by: userId,
        rejected_at: trx.fn.now(),
        reject_reason: reason,
      });
      await this.audit.record(trx, {
        entity: 'qlt_staff_meal',
        entityId: id,
        action: 'reject',
        reason,
        actorUserId: userId,
      });
      await this.notifications.resolve(trx, { kind: 'qlt_staff_meal', id });
      await this.notifications.notify(trx, {
        type: 'qlt.approval_result',
        params: { kind: 'staff_meal', result: 'rejected', reason },
        entity: { kind: 'qlt_staff_meal', id },
        branchId: meal.branch_id,
        actorUserId: userId,
        recipients: { userIds: [meal.created_by] },
      });
    });

    return this.get(id, scope);
  }

  async voidMeal(
    id: string,
    reason: string,
    userId: string,
    scope: DataScope,
  ): Promise<StaffMeal> {
    const knex = this.database.getConnection();

    await knex.transaction(async (trx) => {
      const meal = await this.lock(trx, id, scope);

      if (meal.status !== 'approved') {
        throw new ConflictException({
          code: 'MEAL_NOT_APPROVED',
          message: 'Only an approved record can be voided.',
        });
      }

      for (const movementId of meal.movement_ids) {
        await this.stock.postInternalReversal(
          trx,
          movementId,
          `QLT void: ${reason}`,
          userId,
        );
      }

      await trx('qlt_staff_meals').withSchema(APP).where({ id }).update({
        status: 'voided',
        voided_by: userId,
        voided_at: trx.fn.now(),
        void_reason: reason,
      });
      await this.audit.record(trx, {
        entity: 'qlt_staff_meal',
        entityId: id,
        action: 'void',
        reason,
        actorUserId: userId,
      });
    });

    return this.get(id, scope);
  }

  /* ---------------- limits ---------------- */

  listLimits(): Promise<MealLimit[]> {
    return this.database
      .getConnection()('qlt_staff_meal_limits')
      .withSchema(APP)
      .select<MealLimit[]>(
        'id',
        'kind',
        'employee_id',
        'daily_max_count',
        'monthly_max_value',
      )
      .orderBy('kind');
  }

  async setLimit(dto: SetMealLimitDto, userId: string): Promise<MealLimit[]> {
    const knex = this.database.getConnection();
    const existing = await knex('qlt_staff_meal_limits')
      .withSchema(APP)
      .where({ kind: dto.kind })
      .modify((q) => {
        if (dto.employee_id) void q.where({ employee_id: dto.employee_id });
        else void q.whereNull('employee_id');
      })
      .select<{ id: string }[]>('id')
      .first();
    const values = {
      daily_max_count: dto.daily_max_count,
      monthly_max_value: dec4(dto.monthly_max_value),
      updated_by: userId,
      updated_at: knex.fn.now(),
    };

    if (existing) {
      await knex('qlt_staff_meal_limits')
        .withSchema(APP)
        .where({ id: existing.id })
        .update(values);
    } else {
      await knex('qlt_staff_meal_limits')
        .withSchema(APP)
        .insert({
          kind: dto.kind,
          employee_id: dto.employee_id ?? null,
          ...values,
        });
    }

    await this.audit.record(knex, {
      entity: 'qlt_staff_meal_limit',
      action: 'set',
      after: dto,
      actorUserId: userId,
    });

    return this.listLimits();
  }

  /* monthly report for the owner: by kind and by registering user */
  async report(
    query: MealReportQueryDto,
    scope: DataScope,
  ): Promise<MealReportRow[]> {
    const from = `${query.month}-01`;
    const to = monthEnd(from);
    const sc = scopeSql(scope, 'm.branch_id');

    return rawRows<MealReportRow>(
      this.database.getConnection(),
      `SELECT m.kind, m.created_by AS registered_by, u.full_name AS registered_by_name,
              count(*)::int AS records,
              COALESCE(SUM(COALESCE(m.cost_value, m.estimated_cost)), 0)::text AS total_value
         FROM ${APP}.qlt_staff_meals m
         JOIN ${APP}.sec_users u ON u.id = m.created_by
        WHERE m.status = 'approved' AND m.business_date BETWEEN ? AND ?
          ${query.branch_id ? 'AND m.branch_id = ?' : ''}${sc.sql}
        GROUP BY m.kind, m.created_by, u.full_name
        ORDER BY m.kind, total_value DESC`,
      [from, to, ...(query.branch_id ? [query.branch_id] : []), ...sc.bindings],
    );
  }

  /* ---------------- internals ---------------- */

  private async limitCheck(
    trx: Knex.Transaction,
    dto: CreateMealDto,
    userId: string,
    businessDate: string,
    estimated: Decimal,
    dishGroupId?: string,
  ): Promise<'daily_limit' | 'monthly_limit' | null> {
    const subjectCol = dto.kind === 'staff_meal' ? 'employee_id' : 'created_by';
    const subject =
      dto.kind === 'staff_meal' ? (dto.employee_id as string) : userId;
    const limits = await trx('qlt_staff_meal_limits')
      .withSchema(APP)
      .where({ kind: dto.kind })
      .andWhere((b) => {
        void b.whereNull('employee_id');

        if (dto.employee_id) void b.orWhere({ employee_id: dto.employee_id });
      })
      .select<MealLimit[]>(
        'id',
        'kind',
        'employee_id',
        'daily_max_count',
        'monthly_max_value',
      );
    const limit =
      limits.find((l) => l.employee_id !== null) ??
      limits.find((l) => l.employee_id === null);

    if (!limit) return null;

    const day = await rawRows<{ n: string }>(
      trx,
      `SELECT count(DISTINCT COALESCE(dish_group_id::text, id::text))::text AS n
         FROM ${APP}.qlt_staff_meals
        WHERE kind = ? AND ${subjectCol} = ? AND business_date = ?
          AND status IN ('approved', 'pending_approval')
          AND (dish_group_id IS NULL OR dish_group_id <> ?::uuid)`,
      [dto.kind, subject, businessDate, dishGroupId ?? NIL_UUID],
    );

    if (Number(day[0]?.n ?? 0) + 1 > limit.daily_max_count)
      return 'daily_limit';

    const month = await rawRows<{ v: string }>(
      trx,
      `SELECT COALESCE(SUM(COALESCE(cost_value, estimated_cost)), 0)::text AS v
         FROM ${APP}.qlt_staff_meals
        WHERE kind = ? AND ${subjectCol} = ? AND business_date BETWEEN ? AND ?
          AND status IN ('approved', 'pending_approval')`,
      [dto.kind, subject, monthStart(businessDate), monthEnd(businessDate)],
    );

    if (
      new Decimal(month[0]?.v ?? '0')
        .plus(estimated)
        .gt(limit.monthly_max_value)
    ) {
      return 'monthly_limit';
    }

    return null;
  }

  private async lock(
    trx: Knex.Transaction,
    id: string,
    scope: DataScope,
  ): Promise<{
    id: string;
    branch_id: string;
    status: string;
    created_by: string;
    movement_ids: string[];
  }> {
    const row = await trx('qlt_staff_meals')
      .withSchema(APP)
      .where({ id })
      .select<
        {
          id: string;
          branch_id: string;
          status: string;
          created_by: string;
          movement_ids: string[];
        }[]
      >('id', 'branch_id', 'status', 'created_by', 'movement_ids')
      .forUpdate()
      .first();

    if (!row) throw notFound('STAFF_MEAL_NOT_FOUND', 'Record was not found.');

    assertBranchInScope(scope, row.branch_id);

    return row;
  }

  /* FEFO issue of the item; the final value is what the stock really cost */
  private async postStock(
    trx: Knex.Transaction,
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<void> {
    const meal = await trx('qlt_staff_meals')
      .withSchema(APP)
      .where({ id })
      .select<
        {
          item_id: string;
          warehouse_id: string;
          qty: string;
          uom_id: string;
          kind: string;
        }[]
      >('item_id', 'warehouse_id', 'qty', 'uom_id', 'kind')
      .first();

    if (!meal) throw notFound('STAFF_MEAL_NOT_FOUND', 'Record was not found.');

    const movement: CreateStockMovementDto = {
      item_id: meal.item_id,
      warehouse_id: meal.warehouse_id,
      movement_type: 'issue',
      qty: Number(meal.qty),
      uom_id: meal.uom_id,
      source_type: 'qlt_staff_meal',
      source_ref_id: id,
      reason: `QLT ${meal.kind}`,
    };
    const rows = await this.stock.postDocumentMovement(
      trx,
      movement,
      user.claims.sub,
      scope,
      user.authorization.assignments,
    );
    const cost = rows.reduce(
      (sum, r) => sum.plus(new Decimal(r.total_cost ?? '0').abs()),
      new Decimal(0),
    );

    await trx('qlt_staff_meals')
      .withSchema(APP)
      .where({ id })
      .update({ movement_ids: rows.map((r) => r.id), cost_value: dec4(cost) });
  }
}
