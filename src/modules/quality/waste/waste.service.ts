import { randomUUID } from 'node:crypto';

import {
  ConflictException,
  Injectable,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { StockMovementsService } from '../../inventory/stock-movements/stock-movements.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { QualityAlertsService } from '../alerts/quality-alerts.service';
import { QualityAuditService } from '../common/quality-audit.service';
import { QualitySettingsService } from '../common/quality-settings.service';
import {
  APP,
  dec4,
  isUniqueViolation,
  loadBranch,
  localDate,
  notFound,
  pageOf,
  scopeBranches,
  validationError,
} from '../common/quality.util';
import type { Db } from '../common/quality.util';
import {
  CreateWasteLogDto,
  CreateWasteReasonDto,
  ListWasteQueryDto,
  SetWastePolicyDto,
  UpdateWasteReasonDto,
} from '../dto/quality.dto';
import { SodService } from '../sod/sod.service';

export interface WasteReason {
  id: string;
  code: string;
  name_ar: string;
  name_en: string;
  stages: string[];
  is_active: boolean;
  sort_order: number;
}

export interface WastePolicy {
  id: string;
  branch_id: string | null;
  approval_threshold: string;
  updated_at: Date;
}

export interface WasteLog {
  id: string;
  branch_id: string;
  business_date: string;
  warehouse_id: string;
  item_id: string;
  item_name: string;
  batch_id: string;
  batch_no: string;
  stage: string;
  reason_code: string;
  reason_name_ar: string;
  reason_name_en: string;
  qty: string;
  uom_id: string;
  unit_cost: string;
  cost_value: string;
  status: 'pending_approval' | 'approved' | 'rejected' | 'voided';
  production_ref_type: string | null;
  production_order_id: string | null;
  notes: string | null;
  movement_ids: string[];
  created_by: string;
  created_at: Date;
  approved_by: string | null;
  approved_at: Date | null;
  self_approved: boolean;
  rejected_by: string | null;
  reject_reason: string | null;
  voided_by: string | null;
  voided_at: Date | null;
  void_reason: string | null;
}

interface BatchRow {
  id: string;
  item_id: string;
  batch_no: string;
  unit_cost: string | null;
  item_name: string;
  base_uom_id: string;
  moving_avg_cost: string;
}

interface LocQty {
  location_id: string | null;
  qty: string;
}

const REASON_COLUMNS = [
  'id',
  'code',
  'name_ar',
  'name_en',
  'stages',
  'is_active',
  'sort_order',
];

/*
 * FR-QLT-002 - waste log. The value is forced from the batch unit cost
 * (BR-QLT-03); above the branch threshold the record waits for approval
 * and the stock is untouched until then (BR-QLT-04); an approved record is
 * never deleted, only voided with a reversing movement.
 */
@Injectable()
export class WasteService {
  constructor(
    private readonly database: DatabaseService,
    private readonly stock: StockMovementsService,
    private readonly alerts: QualityAlertsService,
    private readonly sod: SodService,
    private readonly audit: QualityAuditService,
    private readonly notifications: NotificationsService,
    private readonly settings: QualitySettingsService,
  ) {}

  /* ---------------- reasons ---------------- */

  listReasons(activeOnly: boolean): Promise<WasteReason[]> {
    const q = this.database
      .getConnection()('qlt_waste_reasons')
      .withSchema(APP)
      .select<WasteReason[]>(REASON_COLUMNS)
      .orderBy('sort_order')
      .orderBy('code');

    if (activeOnly) void q.where({ is_active: true });

    return q;
  }

  async createReason(
    dto: CreateWasteReasonDto,
    actorUserId: string,
  ): Promise<WasteReason> {
    const knex = this.database.getConnection();

    try {
      const rows = await knex('qlt_waste_reasons')
        .withSchema(APP)
        .insert({
          code: dto.code,
          name_ar: dto.name_ar,
          name_en: dto.name_en,
          stages: dto.stages,
          sort_order: dto.sort_order ?? 0,
        })
        .returning<WasteReason[]>(REASON_COLUMNS);

      await this.audit.record(knex, {
        entity: 'qlt_waste_reason',
        entityId: rows[0].id,
        action: 'create',
        after: dto,
        actorUserId,
      });

      return rows[0];
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException({
          code: 'REASON_CODE_EXISTS',
          message: 'A waste reason with this code already exists.',
        });
      }

      throw error;
    }
  }

  async updateReason(
    id: string,
    dto: UpdateWasteReasonDto,
    actorUserId: string,
  ): Promise<WasteReason> {
    const knex = this.database.getConnection();
    const patch: Record<string, unknown> = { updated_at: knex.fn.now() };

    for (const [key, value] of Object.entries(dto)) {
      if (value !== undefined) patch[key] = value;
    }

    const rows = await knex('qlt_waste_reasons')
      .withSchema(APP)
      .where({ id })
      .update(patch)
      .returning<WasteReason[]>(REASON_COLUMNS);

    if (rows.length === 0) {
      throw notFound('REASON_NOT_FOUND', 'Waste reason was not found.');
    }

    await this.audit.record(knex, {
      entity: 'qlt_waste_reason',
      entityId: id,
      action: 'update',
      after: dto,
      actorUserId,
    });

    return rows[0];
  }

  /* ---------------- policy ---------------- */

  async listPolicies(scope: DataScope): Promise<WastePolicy[]> {
    const q = this.database
      .getConnection()('qlt_waste_policy')
      .withSchema(APP)
      .select<WastePolicy[]>(
        'id',
        'branch_id',
        'approval_threshold',
        'updated_at',
      );

    scopeBranches(q, 'branch_id', scope);

    return q.orderBy('branch_id');
  }

  async setPolicy(
    dto: SetWastePolicyDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<WastePolicy> {
    const knex = this.database.getConnection();

    if (dto.branch_id) {
      assertBranchInScope(scope, dto.branch_id);
      await loadBranch(knex, dto.branch_id);
    } else if (!scope.all_branches) {
      assertBranchInScope(scope, null);
    }

    const existing = await knex('qlt_waste_policy')
      .withSchema(APP)
      .modify((q) => {
        if (dto.branch_id) void q.where({ branch_id: dto.branch_id });
        else void q.whereNull('branch_id');
      })
      .select<{ id: string; approval_threshold: string }[]>(
        'id',
        'approval_threshold',
      )
      .first();
    const value = dec4(dto.approval_threshold);

    if (existing) {
      await knex('qlt_waste_policy')
        .withSchema(APP)
        .where({ id: existing.id })
        .update({
          approval_threshold: value,
          updated_by: actorUserId,
          updated_at: knex.fn.now(),
        });
    } else {
      await knex('qlt_waste_policy')
        .withSchema(APP)
        .insert({
          branch_id: dto.branch_id ?? null,
          approval_threshold: value,
          updated_by: actorUserId,
        });
    }

    await this.audit.record(knex, {
      entity: 'qlt_waste_policy',
      action: 'set',
      before: existing ?? null,
      after: { branch_id: dto.branch_id ?? null, approval_threshold: value },
      actorUserId,
    });

    const rows = await this.listPolicies(scope);

    return rows.find(
      (r) => r.branch_id === (dto.branch_id ?? null),
    ) as WastePolicy;
  }

  /* branch row, else the default row, else 50 */
  async thresholdFor(db: Db, branchId: string): Promise<Decimal> {
    const rows = await db('qlt_waste_policy')
      .withSchema(APP)
      .where((b) => {
        void b.where({ branch_id: branchId }).orWhereNull('branch_id');
      })
      .select<{ branch_id: string | null; approval_threshold: string }[]>(
        'branch_id',
        'approval_threshold',
      );
    const own = rows.find((r) => r.branch_id === branchId);
    const fallback = rows.find((r) => r.branch_id === null);

    return new Decimal(
      own?.approval_threshold ?? fallback?.approval_threshold ?? '50',
    );
  }

  /* ---------------- logs ---------------- */

  private logQuery(db: Db): Knex.QueryBuilder {
    return db('qlt_waste_logs as l')
      .withSchema(APP)
      .join('qlt_waste_reasons as r', 'r.id', 'l.reason_id')
      .join('inv_items as i', 'i.id', 'l.item_id')
      .join('inv_batches as b', 'b.id', 'l.batch_id');
  }

  private columns(db: Db): (string | Knex.Raw)[] {
    return [
      'l.id',
      'l.branch_id',
      db.raw('l.business_date::text as business_date'),
      'l.warehouse_id',
      'l.item_id',
      'i.name as item_name',
      'l.batch_id',
      'b.batch_no',
      'l.stage',
      'r.code as reason_code',
      'r.name_ar as reason_name_ar',
      'r.name_en as reason_name_en',
      'l.qty',
      'l.uom_id',
      'l.unit_cost',
      'l.cost_value',
      'l.status',
      'l.production_ref_type',
      'l.production_order_id',
      'l.notes',
      'l.movement_ids',
      'l.created_by',
      'l.created_at',
      'l.approved_by',
      'l.approved_at',
      'l.self_approved',
      'l.rejected_by',
      'l.reject_reason',
      'l.voided_by',
      'l.voided_at',
      'l.void_reason',
    ];
  }

  async getLog(id: string, scope: DataScope, db?: Db): Promise<WasteLog> {
    const conn = db ?? this.database.getConnection();
    const q = this.logQuery(conn).where('l.id', id);

    scopeBranches(q, 'l.branch_id', scope);

    const row = await q.select<WasteLog[]>(this.columns(conn)).first();

    if (!row)
      throw notFound('WASTE_LOG_NOT_FOUND', 'Waste record was not found.');

    return row;
  }

  async listLogs(
    query: ListWasteQueryDto,
    scope: DataScope,
  ): Promise<{
    items: WasteLog[];
    total: number;
    by_reason: Record<string, string>;
    total_value: string;
  }> {
    const { limit, offset } = pageOf(query.limit, query.offset);
    const conn = this.database.getConnection();
    const base = this.logQuery(conn);

    scopeBranches(base, 'l.branch_id', scope);

    if (query.branch_id) void base.where('l.branch_id', query.branch_id);
    if (query.status) void base.where('l.status', query.status);
    if (query.stage) void base.where('l.stage', query.stage);
    if (query.reason_code) void base.where('r.code', query.reason_code);
    if (query.item_id) void base.where('l.item_id', query.item_id);
    if (query.batch_id) void base.where('l.batch_id', query.batch_id);
    if (query.from) void base.where('l.business_date', '>=', query.from);
    if (query.to) void base.where('l.business_date', '<=', query.to);

    const totals = await base
      .clone()
      .where('l.status', 'approved')
      .select<{ code: string; value: string }[]>(
        'r.code as code',
        conn.raw('SUM(l.cost_value)::text as value'),
      )
      .groupBy('r.code');
    const count = await base
      .clone()
      .count<{ count: string }[]>('l.id as count')
      .first();
    const items = await base
      .clone()
      .select<WasteLog[]>(this.columns(conn))
      .orderBy('l.created_at', 'desc')
      .limit(limit)
      .offset(offset);

    const byReason: Record<string, string> = {};
    let sum = new Decimal(0);

    for (const t of totals) {
      byReason[t.code] = dec4(t.value);
      sum = sum.plus(t.value);
    }

    return {
      items,
      total: Number(count?.count ?? 0),
      by_reason: byReason,
      total_value: dec4(sum),
    };
  }

  async create(
    dto: CreateWasteLogDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<WasteLog> {
    assertBranchInScope(scope, dto.branch_id);

    const knex = this.database.getConnection();
    const userId = user.claims.sub;

    if (dto.client_generated_id) {
      const prior = await knex('qlt_waste_logs')
        .withSchema(APP)
        .where({ client_generated_id: dto.client_generated_id })
        .select<{ id: string }[]>('id')
        .first();

      if (prior) return this.getLog(prior.id, scope);
    }

    let createdId = '';

    try {
      await knex.transaction(async (trx) => {
        const branch = await loadBranch(trx, dto.branch_id);

        if (branch.status !== 'active') {
          throw validationError('Branch is not active.');
        }

        const warehouse = await trx('warehouses')
          .withSchema(APP)
          .where({ id: dto.warehouse_id })
          .select<{ id: string; branch_id: string | null }[]>('id', 'branch_id')
          .first();

        if (!warehouse || warehouse.branch_id !== dto.branch_id) {
          throw validationError('Warehouse does not belong to this branch.');
        }

        const batch = await trx('inv_batches as b')
          .withSchema(APP)
          .join('inv_items as i', 'i.id', 'b.item_id')
          .where('b.id', dto.batch_id)
          .select<BatchRow[]>(
            'b.id',
            'b.item_id',
            'b.batch_no',
            'b.unit_cost',
            'i.name as item_name',
            'i.base_uom_id',
            'i.moving_avg_cost',
          )
          .first();

        if (!batch) {
          throw notFound('BATCH_NOT_FOUND', 'Batch was not found.');
        }

        const reason = await trx('qlt_waste_reasons')
          .withSchema(APP)
          .whereRaw('lower(code) = lower(?)', [dto.reason_code])
          .select<WasteReason[]>(REASON_COLUMNS)
          .first();

        if (!reason || !reason.is_active) {
          throw validationError('Waste reason is not in the approved list.');
        }

        if (!reason.stages.includes(dto.stage)) {
          throw validationError(
            `Reason ${reason.code} is not allowed at stage ${dto.stage}.`,
          );
        }

        const qty = new Decimal(dto.qty);

        await this.allocate(
          trx,
          batch.id,
          dto.warehouse_id,
          qty,
          dto.location_id,
        );

        /* BR-QLT-03 - the value comes from the batch, never from the user */
        const unitCost = new Decimal(
          batch.unit_cost ?? batch.moving_avg_cost ?? '0',
        );
        const value = qty.mul(unitCost);
        const threshold = await this.thresholdFor(trx, dto.branch_id);
        const pending = value.gt(threshold);
        const production = await this.findProduction(trx, dto, batch);
        const id = randomUUID();

        await trx('qlt_waste_logs')
          .withSchema(APP)
          .insert({
            id,
            branch_id: dto.branch_id,
            business_date: localDate(new Date(), branch.timezone_code),
            warehouse_id: dto.warehouse_id,
            item_id: batch.item_id,
            batch_id: batch.id,
            location_id: dto.location_id ?? null,
            stage: dto.stage,
            reason_id: reason.id,
            qty: dec4(qty),
            uom_id: batch.base_uom_id,
            unit_cost: dec4(unitCost),
            cost_value: dec4(value),
            status: pending ? 'pending_approval' : 'approved',
            production_ref_type: production?.type ?? null,
            production_order_id: production?.id ?? null,
            notes: dto.notes ?? null,
            client_generated_id: dto.client_generated_id ?? null,
            created_by: userId,
            approved_by: pending ? null : userId,
            approved_at: pending ? null : trx.fn.now(),
          });

        if (!pending) {
          await this.postStock(trx, id, user, scope);
        }

        await this.audit.record(trx, {
          entity: 'qlt_waste_log',
          entityId: id,
          action: pending ? 'create_pending' : 'create',
          after: {
            qty: dec4(qty),
            cost_value: dec4(value),
            status: pending ? 'pending_approval' : 'approved',
          },
          actorUserId: userId,
        });

        if (pending) {
          await this.alerts.raise(trx, {
            eventType: 'waste_pending_approval',
            branchId: dto.branch_id,
            title: `Waste ${batch.item_name} ${dec4(value)} awaits approval`,
            entityType: 'qlt_waste_log',
            entityId: id,
            actorUserId: userId,
          });
          await this.notifications.notify(trx, {
            type: 'qlt.approval_pending',
            params: {
              kind: 'waste_log',
              value: dec4(value),
              item: batch.item_name,
            },
            entity: { kind: 'qlt_waste_log', id, label: batch.item_name },
            branchId: dto.branch_id,
            actorUserId: userId,
            recipients: {
              permissions: [
                { code: 'qlt.waste_log.approve', branchId: dto.branch_id },
              ],
            },
            excludeUserIds: [userId],
            dedupeKey: `qlt-waste-pending:${id}`,
          });
        }

        await this.checkRepeated(
          trx,
          dto.branch_id,
          batch.item_id,
          reason.id,
          reason.code,
          batch.item_name,
        );
        createdId = id;
      });
    } catch (error) {
      if (
        dto.client_generated_id &&
        isUniqueViolation(error, 'ux_qlt_waste_logs_client')
      ) {
        const prior = await knex('qlt_waste_logs')
          .withSchema(APP)
          .where({ client_generated_id: dto.client_generated_id })
          .select<{ id: string }[]>('id')
          .first();

        if (prior) return this.getLog(prior.id, scope);
      }

      throw error;
    }

    return this.getLog(createdId, scope);
  }

  async approve(
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<WasteLog> {
    const knex = this.database.getConnection();
    const userId = user.claims.sub;

    await knex.transaction(async (trx) => {
      const log = await this.lockLog(trx, id, scope);

      if (log.status !== 'pending_approval') {
        throw new ConflictException({
          code: 'WASTE_NOT_PENDING',
          message: 'Only a pending record can be approved.',
        });
      }

      /* BR-QLT-14 */
      const self = await this.sod.check(
        trx,
        'waste_log',
        log.created_by,
        userId,
        log.branch_id,
      );

      await this.postStock(trx, id, user, scope);

      await trx('qlt_waste_logs').withSchema(APP).where({ id }).update({
        status: 'approved',
        approved_by: userId,
        approved_at: trx.fn.now(),
        self_approved: self,
      });

      await this.audit.record(trx, {
        entity: 'qlt_waste_log',
        entityId: id,
        action: 'approve',
        before: { status: 'pending_approval' },
        after: { status: 'approved', self_approved: self },
        actorUserId: userId,
      });
      await this.notifications.resolve(trx, { kind: 'qlt_waste_log', id });
      await this.notifications.notify(trx, {
        type: 'qlt.approval_result',
        params: { kind: 'waste_log', result: 'approved' },
        entity: { kind: 'qlt_waste_log', id },
        branchId: log.branch_id,
        actorUserId: userId,
        recipients: { userIds: [log.created_by] },
      });
    });

    return this.getLog(id, scope);
  }

  async reject(
    id: string,
    reason: string,
    userId: string,
    scope: DataScope,
  ): Promise<WasteLog> {
    const knex = this.database.getConnection();

    await knex.transaction(async (trx) => {
      const log = await this.lockLog(trx, id, scope);

      if (log.status !== 'pending_approval') {
        throw new ConflictException({
          code: 'WASTE_NOT_PENDING',
          message: 'Only a pending record can be rejected.',
        });
      }

      await this.sod.check(
        trx,
        'waste_log',
        log.created_by,
        userId,
        log.branch_id,
      );
      await trx('qlt_waste_logs').withSchema(APP).where({ id }).update({
        status: 'rejected',
        rejected_by: userId,
        rejected_at: trx.fn.now(),
        reject_reason: reason,
      });
      await this.audit.record(trx, {
        entity: 'qlt_waste_log',
        entityId: id,
        action: 'reject',
        reason,
        actorUserId: userId,
      });
      await this.notifications.resolve(trx, { kind: 'qlt_waste_log', id });
      await this.notifications.notify(trx, {
        type: 'qlt.approval_result',
        params: { kind: 'waste_log', result: 'rejected', reason },
        entity: { kind: 'qlt_waste_log', id },
        branchId: log.branch_id,
        actorUserId: userId,
        recipients: { userIds: [log.created_by] },
      });
    });

    return this.getLog(id, scope);
  }

  /* an approved record is never deleted: reverse its movements */
  async voidLog(
    id: string,
    reason: string,
    userId: string,
    scope: DataScope,
  ): Promise<WasteLog> {
    const knex = this.database.getConnection();

    await knex.transaction(async (trx) => {
      const log = await this.lockLog(trx, id, scope);

      if (log.status !== 'approved') {
        throw new ConflictException({
          code: 'WASTE_NOT_APPROVED',
          message: 'Only an approved record can be voided.',
        });
      }

      for (const movementId of log.movement_ids) {
        await this.stock.postInternalReversal(
          trx,
          movementId,
          `QLT void: ${reason}`,
          userId,
        );
      }

      await trx('qlt_waste_logs').withSchema(APP).where({ id }).update({
        status: 'voided',
        voided_by: userId,
        voided_at: trx.fn.now(),
        void_reason: reason,
      });
      await this.audit.record(trx, {
        entity: 'qlt_waste_log',
        entityId: id,
        action: 'void',
        before: { status: 'approved', cost_value: log.cost_value },
        after: { status: 'voided' },
        reason,
        actorUserId: userId,
      });
    });

    return this.getLog(id, scope);
  }

  /* ---------------- internals ---------------- */

  private async lockLog(
    trx: Knex.Transaction,
    id: string,
    scope: DataScope,
  ): Promise<{
    id: string;
    branch_id: string;
    status: string;
    created_by: string;
    movement_ids: string[];
    cost_value: string;
  }> {
    const row = await trx('qlt_waste_logs')
      .withSchema(APP)
      .where({ id })
      .select<
        {
          id: string;
          branch_id: string;
          status: string;
          created_by: string;
          movement_ids: string[];
          cost_value: string;
        }[]
      >('id', 'branch_id', 'status', 'created_by', 'movement_ids', 'cost_value')
      .forUpdate()
      .first();

    if (!row)
      throw notFound('WASTE_LOG_NOT_FOUND', 'Waste record was not found.');

    assertBranchInScope(scope, row.branch_id);

    return row;
  }

  /* shelves of the batch in the warehouse holding enough stock, biggest first */
  private async allocate(
    trx: Knex.Transaction,
    batchId: string,
    warehouseId: string,
    qty: Decimal,
    locationId: string | undefined,
  ): Promise<{ location_id: string | null; qty: Decimal }[]> {
    const result: { rows: LocQty[] } = await trx.raw(
      `SELECT location_id, SUM(qty_signed)::text AS qty
         FROM ${APP}.inv_stock_movements
        WHERE batch_id = ? AND warehouse_id = ?
        GROUP BY location_id
       HAVING SUM(qty_signed) > 0
        ORDER BY SUM(qty_signed) DESC`,
      [batchId, warehouseId],
    );
    const rows = locationId
      ? result.rows.filter((r) => r.location_id === locationId)
      : result.rows;
    const available = rows.reduce((s, r) => s.plus(r.qty), new Decimal(0));

    if (available.lt(qty)) {
      throw new UnprocessableEntityException({
        code: 'INSUFFICIENT_BATCH_QTY',
        message:
          'The quantity exceeds what is left of this batch in the warehouse.',
        qty_in_batch: dec4(available),
        qty_requested: dec4(qty),
      });
    }

    const parts: { location_id: string | null; qty: Decimal }[] = [];
    let remaining = qty;

    for (const r of rows) {
      if (!remaining.gt(0)) break;

      const take = Decimal.min(remaining, new Decimal(r.qty));

      parts.push({ location_id: r.location_id, qty: take });
      remaining = remaining.minus(take);
    }

    return parts;
  }

  private async postStock(
    trx: Knex.Transaction,
    logId: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<void> {
    const log = await trx('qlt_waste_logs')
      .withSchema(APP)
      .where({ id: logId })
      .select<
        {
          item_id: string;
          warehouse_id: string;
          batch_id: string;
          location_id: string | null;
          qty: string;
          reason_id: string;
        }[]
      >(
        'item_id',
        'warehouse_id',
        'batch_id',
        'location_id',
        'qty',
        'reason_id',
      )
      .first();

    if (!log)
      throw notFound('WASTE_LOG_NOT_FOUND', 'Waste record was not found.');

    const parts = await this.allocate(
      trx,
      log.batch_id,
      log.warehouse_id,
      new Decimal(log.qty),
      log.location_id ?? undefined,
    );
    const ids: string[] = [];

    for (const part of parts) {
      const rows = await this.stock.postInternalAdjustment(
        trx,
        {
          item_id: log.item_id,
          warehouse_id: log.warehouse_id,
          location_id: part.location_id,
          batch_id: log.batch_id,
          qty_signed: part.qty.negated().toFixed(4),
          reason: 'QLT waste log',
          source_type: 'qlt_waste',
          source_ref_id: logId,
          movement_type: 'waste',
        },
        user.claims.sub,
        scope,
      );

      for (const row of rows) ids.push(row.id);
    }

    await trx('qlt_waste_logs')
      .withSchema(APP)
      .where({ id: logId })
      .update({ movement_ids: ids });
  }

  /* cooking waste of an item produced by a production batch -> linked automatically */
  private async findProduction(
    trx: Knex.Transaction,
    dto: CreateWasteLogDto,
    batch: BatchRow,
  ): Promise<{ type: string; id: string } | null> {
    if (dto.production_order_id) {
      return {
        type: dto.production_ref_type ?? 'prd_order',
        id: dto.production_order_id,
      };
    }

    if (dto.stage !== 'cooking') return null;

    const prod = await trx('rcp_production_batches')
      .withSchema(APP)
      .where({ inv_batch_id: batch.id })
      .select<{ id: string }[]>('id')
      .first();

    return prod ? { type: 'rcp_production', id: prod.id } : null;
  }

  private async checkRepeated(
    trx: Knex.Transaction,
    branchId: string,
    itemId: string,
    reasonId: string,
    reasonCode: string,
    itemName: string,
  ): Promise<void> {
    const settings = await this.settings.get(trx);
    const row = await trx('qlt_waste_logs')
      .withSchema(APP)
      .where({ branch_id: branchId, item_id: itemId, reason_id: reasonId })
      .whereIn('status', ['approved', 'pending_approval'])
      .andWhereRaw(`created_at >= now() - (? * interval '1 day')`, [
        settings.waste_repeat_days,
      ])
      .count<{ count: string }[]>('id as count')
      .first();

    if (Number(row?.count ?? 0) >= settings.waste_repeat_count) {
      await this.alerts.raise(trx, {
        eventType: 'waste_repeated',
        branchId,
        title: `Repeated waste: ${itemName} (${reasonCode})`,
        message: `${row?.count ?? 0} records within ${settings.waste_repeat_days} days`,
        entityType: 'inv_item',
        entityId: itemId,
        dedupeKey: `waste-repeat:${branchId}:${itemId}:${reasonId}`,
      });
    }
  }
}
