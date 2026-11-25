import { ConflictException, Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { QualityAlertsService } from '../alerts/quality-alerts.service';
import { QualityAuditService } from '../common/quality-audit.service';
import {
  APP,
  isUniqueViolation,
  notFound,
  pageOf,
  rawRows,
  validationError,
} from '../common/quality.util';
import { ListHoldsQueryDto } from '../dto/quality.dto';
import { SodService } from '../sod/sod.service';
import { TraceService } from '../trace/trace.service';

export interface BatchHold {
  id: string;
  batch_id: string;
  batch_no: string;
  item_name: string;
  kind: 'hold' | 'recall';
  status: 'active' | 'released' | 'closed';
  reason: string;
  created_by: string;
  created_at: Date;
  escalated_by: string | null;
  escalated_at: Date | null;
  released_by: string | null;
  released_at: Date | null;
  release_note: string | null;
  self_released: boolean;
  closed_by: string | null;
  closed_at: Date | null;
  close_reason: string | null;
  affected_orders_count: number;
}

export interface RecallAffected {
  order_id: string;
  branch_id: string;
  business_date: string;
  order_daily_no: number;
  line_id: string | null;
  item_name: string | null;
  customer_id: string | null;
  qty: string;
  depth: number;
}

export interface ItemHoldCheck {
  on_hold: boolean;
  code: 'ITEM_ON_HOLD' | null;
  holds: { hold_id: string; kind: string; batch_no: string; item_id: string }[];
}

const FULL_SCOPE: DataScope = {
  all_branches: true,
  branch_ids: [],
  excluded_branch_ids: [],
};

const SELECT_HOLD = `
  SELECT h.id, h.batch_id, b.batch_no, i.name AS item_name, h.kind, h.status, h.reason,
         h.created_by, h.created_at, h.escalated_by, h.escalated_at, h.released_by,
         h.released_at, h.release_note, h.self_released, h.closed_by, h.closed_at,
         h.close_reason, h.affected_orders_count
    FROM ${APP}.qlt_batch_holds h
    JOIN ${APP}.inv_batches b ON b.id = h.batch_id
    JOIN ${APP}.inv_items i ON i.id = b.item_id`;

/*
 * FR-QLT-006 - hold -> recall. The stock side is inv_batches.is_blocked
 * (excluded from FEFO and from every issue); the recall list is built from
 * the forward trace, never by hand (BR-QLT-09). An active recall is never
 * deleted, only closed with a reason.
 */
@Injectable()
export class HoldsService {
  constructor(
    private readonly database: DatabaseService,
    private readonly trace: TraceService,
    private readonly alerts: QualityAlertsService,
    private readonly sod: SodService,
    private readonly audit: QualityAuditService,
  ) {}

  async list(
    query: ListHoldsQueryDto,
  ): Promise<{ items: BatchHold[]; total: number }> {
    const { limit, offset } = pageOf(query.limit, query.offset);
    const conds: string[] = [];
    const binds: unknown[] = [];

    if (query.status) {
      conds.push('h.status = ?');
      binds.push(query.status);
    }
    if (query.kind) {
      conds.push('h.kind = ?');
      binds.push(query.kind);
    }
    if (query.batch_id) {
      conds.push('h.batch_id = ?');
      binds.push(query.batch_id);
    }

    const where = conds.length > 0 ? ` WHERE ${conds.join(' AND ')}` : '';
    const knex = this.database.getConnection();
    const items = await rawRows<BatchHold>(
      knex,
      `${SELECT_HOLD}${where} ORDER BY h.created_at DESC LIMIT ? OFFSET ?`,
      [...binds, limit, offset],
    );
    const total = await rawRows<{ count: string }>(
      knex,
      `SELECT count(*)::text AS count FROM ${APP}.qlt_batch_holds h${where}`,
      binds,
    );

    return { items, total: Number(total[0]?.count ?? 0) };
  }

  async get(id: string): Promise<BatchHold> {
    const rows = await rawRows<BatchHold>(
      this.database.getConnection(),
      `${SELECT_HOLD} WHERE h.id = ?`,
      [id],
    );

    if (rows.length === 0)
      throw notFound('HOLD_NOT_FOUND', 'Hold was not found.');

    return rows[0];
  }

  async create(
    batchId: string,
    reason: string,
    userId: string,
  ): Promise<BatchHold> {
    const knex = this.database.getConnection();
    let holdId = '';

    try {
      await knex.transaction(async (trx) => {
        const batch = await trx('inv_batches')
          .withSchema(APP)
          .where({ id: batchId })
          .select<{ id: string; is_blocked: boolean; batch_no: string }[]>(
            'id',
            'is_blocked',
            'batch_no',
          )
          .forUpdate()
          .first();

        if (!batch) throw notFound('BATCH_NOT_FOUND', 'Batch was not found.');

        const rows = await trx('qlt_batch_holds')
          .withSchema(APP)
          .insert({
            batch_id: batchId,
            reason,
            created_by: userId,
            was_already_blocked: batch.is_blocked,
          })
          .returning<{ id: string }[]>('id');

        holdId = rows[0].id;

        if (!batch.is_blocked) {
          await trx('inv_batches')
            .withSchema(APP)
            .where({ id: batchId })
            .update({
              is_blocked: true,
              blocked_reason: `QLT hold: ${reason}`.slice(0, 500),
              blocked_at: trx.fn.now(),
              blocked_by: userId,
            });
        }

        await this.audit.record(trx, {
          entity: 'qlt_batch_hold',
          entityId: holdId,
          action: 'hold',
          after: { batch_id: batchId },
          reason,
          actorUserId: userId,
        });
        await this.alerts.raise(trx, {
          eventType: 'batch_hold',
          branchId: null,
          title: `Batch ${batch.batch_no} on hold`,
          message: reason,
          entityType: 'qlt_batch_hold',
          entityId: holdId,
          actorUserId: userId,
        });
      });
    } catch (error) {
      if (isUniqueViolation(error, 'ux_qlt_holds_one_active')) {
        throw new ConflictException({
          code: 'HOLD_ALREADY_ACTIVE',
          message: 'This batch already has an active hold or recall.',
        });
      }

      throw error;
    }

    return this.get(holdId);
  }

  async release(id: string, note: string, userId: string): Promise<BatchHold> {
    const knex = this.database.getConnection();

    await knex.transaction(async (trx) => {
      const hold = await this.lock(trx, id);

      if (hold.status !== 'active') {
        throw new ConflictException({
          code: 'HOLD_NOT_ACTIVE',
          message: 'The hold is not active.',
        });
      }

      if (hold.kind === 'recall') {
        throw new ConflictException({
          code: 'RECALL_MUST_BE_CLOSED',
          message: 'A recall cannot be released; close it with a reason.',
        });
      }

      const self = await this.sod.check(
        trx,
        'batch_hold',
        hold.created_by,
        userId,
        null,
      );

      await trx('qlt_batch_holds').withSchema(APP).where({ id }).update({
        status: 'released',
        released_by: userId,
        released_at: trx.fn.now(),
        release_note: note,
        self_released: self,
      });

      if (!hold.was_already_blocked) {
        await trx('inv_batches')
          .withSchema(APP)
          .where({ id: hold.batch_id })
          .update({
            is_blocked: false,
            blocked_reason: null,
            blocked_at: null,
            blocked_by: null,
          });
      }

      await this.audit.record(trx, {
        entity: 'qlt_batch_hold',
        entityId: id,
        action: 'release',
        reason: note,
        after: { self_released: self },
        actorUserId: userId,
      });
    });

    return this.get(id);
  }

  async escalate(id: string, userId: string): Promise<BatchHold> {
    const knex = this.database.getConnection();

    await knex.transaction(async (trx) => {
      const hold = await this.lock(trx, id);

      if (hold.status !== 'active') {
        throw new ConflictException({
          code: 'HOLD_NOT_ACTIVE',
          message: 'The hold is not active.',
        });
      }

      if (hold.kind === 'recall') {
        throw new ConflictException({
          code: 'ALREADY_RECALL',
          message: 'Already escalated to a recall.',
        });
      }

      const forward = await this.trace.forward(
        hold.batch_id,
        5,
        FULL_SCOPE,
        trx,
      );
      const seen = new Set<string>();

      for (const o of forward.orders) {
        seen.add(o.order_id);
        await trx('qlt_recall_affected').withSchema(APP).insert({
          hold_id: id,
          depth: o.depth,
          order_id: o.order_id,
          branch_id: o.branch_id,
          business_date: o.business_date,
          order_daily_no: o.daily_no,
          line_id: o.line_id,
          item_name: o.item_name,
          customer_id: o.customer_id,
          qty: o.qty,
        });
      }

      await trx('qlt_batch_holds').withSchema(APP).where({ id }).update({
        kind: 'recall',
        escalated_by: userId,
        escalated_at: trx.fn.now(),
        affected_orders_count: seen.size,
      });

      await this.audit.record(trx, {
        entity: 'qlt_batch_hold',
        entityId: id,
        action: 'escalate_to_recall',
        after: { affected_orders: seen.size, has_more: forward.has_more },
        actorUserId: userId,
      });

      /* one alert per branch that sold affected food; critical, escalates */
      const branches = new Set(forward.orders.map((o) => o.branch_id));
      const targets: (string | null)[] =
        branches.size > 0 ? [...branches] : [null];

      for (const branchId of targets) {
        await this.alerts.raise(trx, {
          eventType: 'batch_recall',
          branchId,
          title: `Recall: batch ${forward.batch.batch_no} (${forward.batch.item_name})`,
          message: `${seen.size} affected orders`,
          entityType: 'qlt_batch_hold',
          entityId: id,
          dedupeKey: `recall:${id}:${branchId ?? 'all'}`,
          actorUserId: userId,
        });
      }
    });

    return this.get(id);
  }

  async close(id: string, reason: string, userId: string): Promise<BatchHold> {
    const knex = this.database.getConnection();

    await knex.transaction(async (trx) => {
      const hold = await this.lock(trx, id);

      if (hold.status !== 'active' || hold.kind !== 'recall') {
        throw validationError('Only an active recall can be closed.');
      }

      /* the recalled batch stays blocked: it must never be sold again */
      await trx('qlt_batch_holds').withSchema(APP).where({ id }).update({
        status: 'closed',
        closed_by: userId,
        closed_at: trx.fn.now(),
        close_reason: reason,
      });
      await this.audit.record(trx, {
        entity: 'qlt_batch_hold',
        entityId: id,
        action: 'close_recall',
        reason,
        actorUserId: userId,
      });
    });

    return this.get(id);
  }

  async affected(id: string, scope: DataScope): Promise<RecallAffected[]> {
    await this.get(id);

    const q = this.database
      .getConnection()('qlt_recall_affected')
      .withSchema(APP)
      .where({ hold_id: id })
      .select<RecallAffected[]>(
        'order_id',
        'branch_id',
        'order_daily_no',
        'line_id',
        'item_name',
        'customer_id',
        'qty',
        'depth',
      )
      .select(
        this.database
          .getConnection()
          .raw('business_date::text as business_date'),
      )
      .orderBy('business_date')
      .orderBy('order_daily_no');

    if (!scope.all_branches) void q.whereIn('branch_id', scope.branch_ids);
    else if (scope.excluded_branch_ids.length > 0)
      void q.whereNotIn('branch_id', scope.excluded_branch_ids);

    return q;
  }

  /*
   * BR-QLT-08 - for POS: may this menu item be sold in this branch?
   * Not when an ingredient has a held batch with stock here and either the
   * hold is a recall or no free (unblocked) stock of that ingredient is left.
   */
  async checkMenuItem(
    menuItemId: string,
    branchId: string,
  ): Promise<ItemHoldCheck> {
    const rows = await rawRows<{
      hold_id: string;
      kind: string;
      batch_no: string;
      item_id: string;
    }>(
      this.database.getConnection(),
      `SELECT DISTINCT h.id AS hold_id, h.kind, b.batch_no, g.inventory_item_id AS item_id
         FROM ${APP}.rcp_recipes r
         JOIN ${APP}.rcp_recipe_ingredients g
           ON g.version_id = r.current_version_id AND g.is_optional = false
         JOIN ${APP}.inv_batches b ON b.item_id = g.inventory_item_id
         JOIN ${APP}.qlt_batch_holds h ON h.batch_id = b.id AND h.status = 'active'
        WHERE r.menu_item_id = ? AND r.recipe_type = 'menu' AND r.status = 'active'
          AND (r.branch_id = ? OR r.branch_id IS NULL)
          AND (SELECT COALESCE(SUM(m.qty_signed), 0)
                 FROM ${APP}.inv_stock_movements m
                 JOIN ${APP}.warehouses w ON w.id = m.warehouse_id
                WHERE m.batch_id = b.id AND w.branch_id = ?) > 0
          AND (h.kind = 'recall' OR (
                SELECT COALESCE(SUM(m2.qty_signed), 0)
                  FROM ${APP}.inv_stock_movements m2
                  JOIN ${APP}.warehouses w2 ON w2.id = m2.warehouse_id
                  JOIN ${APP}.inv_batches b2 ON b2.id = m2.batch_id
                 WHERE b2.item_id = g.inventory_item_id AND b2.is_blocked = false
                   AND w2.branch_id = ?) <= 0)`,
      [menuItemId, branchId, branchId, branchId],
    );

    return {
      on_hold: rows.length > 0,
      code: rows.length > 0 ? 'ITEM_ON_HOLD' : null,
      holds: rows,
    };
  }

  private async lock(
    trx: Knex.Transaction,
    id: string,
  ): Promise<{
    id: string;
    batch_id: string;
    kind: string;
    status: string;
    created_by: string;
    was_already_blocked: boolean;
  }> {
    const hold = await trx('qlt_batch_holds')
      .withSchema(APP)
      .where({ id })
      .select<
        {
          id: string;
          batch_id: string;
          kind: string;
          status: string;
          created_by: string;
          was_already_blocked: boolean;
        }[]
      >('id', 'batch_id', 'kind', 'status', 'created_by', 'was_already_blocked')
      .forUpdate()
      .first();

    if (!hold) throw notFound('HOLD_NOT_FOUND', 'Hold was not found.');

    return hold;
  }
}
