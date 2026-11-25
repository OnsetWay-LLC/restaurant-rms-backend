import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthorizationAssignment } from '../../auth/authorization/authorization.types';
import { assertBranchInScope } from '../../auth/authorization/data-scope';
import type { DataScope } from '../../auth/authorization/data-scope';
import { hasPermissionForBranch } from '../../auth/authorization/permission-check';
import type { MappingKey } from '../accounting/accounting.constants';
import { PostingService } from '../accounting/journal-entries/posting.service';
import { MappingsService } from '../accounting/mappings/mappings.service';
import { fetchRestaurantToday } from '../inventory/batches/batch-status';

import {
  CloseProductionOrderDto,
  CommitProductionOrderDto,
  CreateProductionOrderDto,
  LinkTransferDto,
  ListProductionOrdersQueryDto,
  PickLineDto,
  ReasonBodyDto,
  SpoilageDto,
} from './dto/production-orders.dto';
import { RecipeProductionPinService } from './recipe-production-pin.service';
import {
  RecipeProductionOrdersRepository,
  rawRows,
} from './recipe-production-orders.repository';
import { RecipeProductionSettingsService } from './recipe-production-settings.service';
import type {
  OrderDetail,
  OrderList,
  OrderRow,
  OverrideBatch,
  ResolvedTolerance,
} from './recipe-production-orders.types';
import { RecipeProductionService } from './recipe-production.service';

type Db = Knex | Knex.Transaction;

const SYSTEM_TOLERANCE = '5.0000';
const MONEY = 4;

interface Variance {
  variance_qty: Decimal;
  variance_pct: Decimal;
  yield_pct: Decimal;
}

interface JournalLineSpec {
  key: MappingKey;
  amount: Decimal;
  label: string;
}

interface EntryLineRow {
  account_id: string;
  branch_id: string | null;
  debit: string;
  credit: string;
  description: string | null;
  currency_code: string | null;
  original_debit: string | null;
  original_credit: string | null;
  fx_rate: string | null;
  fx_snapshot_id: string | null;
}

interface EntryHeadRow {
  id: string;
  status: string;
  has_fx: boolean;
  fx_is_stale: boolean;
}

function notFound(): NotFoundException {
  return new NotFoundException({
    code: 'PRODUCTION_ORDER_NOT_FOUND',
    message: 'Production order was not found.',
  });
}

function badState(
  code: string,
  message: string,
  status: string,
): ConflictException {
  return new ConflictException({ code, message, status });
}

/*
 * K2_PRD — FR-PRD-001..013. A production order wraps the existing RCP batch
 * (rcp_production_batches): planned -> in_progress (pick list, then the
 * separate commit step that consumes the stock) -> closed (variance
 * explained, tolerance snapshot, journal entry by reason category).
 */
@Injectable()
export class RecipeProductionOrdersService {
  constructor(
    private readonly repository: RecipeProductionOrdersRepository,
    private readonly productionService: RecipeProductionService,
    private readonly posting: PostingService,
    private readonly mappings: MappingsService,
    private readonly settings: RecipeProductionSettingsService,
    private readonly pinService: RecipeProductionPinService,
  ) {}

  /* ------------------------------ create -------------------------- */

  async create(
    dto: CreateProductionOrderDto,
    clientKey: string | undefined,
    scope: DataScope,
    actorUserId: string,
  ): Promise<OrderDetail> {
    const key = clientKey?.trim() || null;

    if (key) {
      const existing = await this.repository.findIdByClientKey(
        this.repository.knex,
        key,
      );

      if (existing) return this.get(existing.id, scope);
    }

    const preview = await this.productionService.preview(
      {
        recipe_id: dto.recipe_id,
        warehouse_id: dto.warehouse_id,
        planned_qty: dto.planned_qty,
      },
      scope,
    );
    const warehouse = await rawRows<{ branch_id: string | null }>(
      this.repository.knex,
      'SELECT branch_id FROM app.warehouses WHERE id = ?',
      [dto.warehouse_id],
    );
    const id = randomUUID();
    const today = await fetchRestaurantToday(this.repository.knex);
    const orderNo = `PO-${today.replace(/-/g, '')}-${id.slice(0, 6).toUpperCase()}`;

    try {
      await this.repository.knex.transaction(async (trx) => {
        await this.repository.insertOrder(trx, {
          id,
          order_no: orderNo,
          status: 'planned',
          source_type: dto.source_type ?? 'kitchen',
          recipe_id: preview.recipe_id,
          version_id: preview.version_id,
          branch_id: warehouse[0]?.branch_id ?? null,
          warehouse_id: dto.warehouse_id,
          output_item_id: preview.output_item_id,
          station: dto.station?.trim() || null,
          planned_qty: new Decimal(dto.planned_qty).toFixed(MONEY),
          qty_uom_id: preview.qty_uom_id,
          planned_output_base_qty: preview.output_base_qty,
          estimated_cost: preview.estimated_cost,
          notes: dto.notes?.trim() || null,
          client_key: key,
          created_by: actorUserId,
        });
        await this.repository.insertHistory(trx, {
          order_id: id,
          from_status: null,
          to_status: 'planned',
          action: 'create',
          reason: null,
          actor_id: actorUserId,
        });
      });
    } catch (error) {
      if (
        key &&
        typeof error === 'object' &&
        error !== null &&
        (error as { code?: unknown }).code === '23505'
      ) {
        const existing = await this.repository.findIdByClientKey(
          this.repository.knex,
          key,
        );

        if (existing) return this.get(existing.id, scope);
      }
      throw error;
    }

    return this.get(id, scope);
  }

  /* ------------------------------ read ---------------------------- */

  async get(id: string, scope: DataScope): Promise<OrderDetail> {
    const db = this.repository.knex;
    const order = await this.repository.findOrder(db, id);

    if (!order) throw notFound();

    assertBranchInScope(scope, order.branch_id);

    const reworks = await this.repository.listReworks(db, { order_id: id });
    const recovered = new Decimal(
      await this.repository.appliedReworkValue(db, id),
    );
    const impact = new Decimal(order.financial_impact);
    const warnings: string[] = [];

    if (order.status === 'in_progress' && order.committed_at) {
      const facts = await this.varianceOf(db, order);

      if (facts && !facts.within) warnings.push('VARIANCE_REASON_REQUIRED');
    }
    if (order.journal_status === 'pending_gl_mapping') {
      warnings.push('JOURNAL_PENDING_GL_MAPPING');
    }
    if (
      order.production_batch_id &&
      (await this.repository.batchIsReversed(db, order.production_batch_id))
    ) {
      warnings.push('PRODUCTION_BATCH_REVERSED');
    }

    return {
      ...order,
      currency_code: await this.repository.baseCurrency(db),
      pick_lines: await this.repository.listPickLines(db, id),
      spoilage: await this.repository.listSpoilage(db, id),
      history: await this.repository.listHistory(db, id),
      transfers: await this.repository.listTransfers(db, id),
      reworks,
      rework_recovered: recovered.toFixed(MONEY),
      net_financial_impact: Decimal.max(impact.minus(recovered), 0).toFixed(
        MONEY,
      ),
      warnings,
    };
  }

  async list(
    query: ListProductionOrdersQueryDto,
    scope: DataScope,
  ): Promise<OrderList> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const result = await this.repository.listOrders({
      status: query.status,
      recipe_id: query.recipe_id,
      branch_id: query.branch_id,
      from: query.from,
      to: query.to,
      scope,
      limit,
      offset: (page - 1) * limit,
    });

    return { ...result, page, limit };
  }

  /* ------------------------------ start + pick list --------------- */

  async start(
    id: string,
    scope: DataScope,
    actorUserId: string,
  ): Promise<OrderDetail> {
    const order = await this.requireInScope(id, scope);

    if (order.status !== 'planned') {
      throw badState(
        'INVALID_ORDER_STATE',
        'Only a planned order can be started.',
        order.status,
      );
    }

    const preview = await this.productionService.preview(
      {
        recipe_id: order.recipe_id,
        warehouse_id: order.warehouse_id,
        planned_qty: Number(order.planned_qty),
      },
      scope,
    );
    /* E1: an order does not start when the warehouse cannot cover the ingredients */
    const shortages = preview.lines
      .filter((line) => !line.is_optional && new Decimal(line.shortage).gt(0))
      .map((line) => ({
        inventory_item_id: line.inventory_item_id,
        item_name: line.item_name,
        required_qty: line.required_qty,
        on_hand: line.on_hand,
        shortage: line.shortage,
      }));

    if (shortages.length > 0) {
      throw new ConflictException({
        code: 'INSUFFICIENT_STOCK',
        message:
          'The warehouse does not have enough of the ingredients to start this order.',
        shortages,
      });
    }

    /* Q2: FEFO unless the production settings say FIFO */
    const strategy = (
      await this.settings.effective(this.repository.knex, order.branch_id)
    ).pick_strategy;

    await this.repository.knex.transaction(async (trx) => {
      const locked = await this.repository.lockOrder(trx, id);

      if (!locked || locked.status !== 'planned') {
        throw badState(
          'INVALID_ORDER_STATE',
          'Only a planned order can be started.',
          locked?.status ?? 'missing',
        );
      }

      const rows: {
        order_id: string;
        inventory_item_id: string;
        required_qty: string;
        suggested_batches: string;
        sort_order: number;
      }[] = [];

      for (const [index, line] of preview.lines.entries()) {
        const suggestion = await this.repository.suggestBatches(
          trx,
          order.warehouse_id,
          line.inventory_item_id,
          line.required_qty,
          strategy,
        );

        rows.push({
          order_id: id,
          inventory_item_id: line.inventory_item_id,
          required_qty: line.required_qty,
          suggested_batches: JSON.stringify(suggestion),
          sort_order: index,
        });
      }

      await this.repository.insertPickLines(trx, rows);
      await this.repository.updateOrder(trx, id, {
        status: 'in_progress',
        pick_strategy: strategy,
      });
      await this.repository.insertHistory(trx, {
        order_id: id,
        from_status: 'planned',
        to_status: 'in_progress',
        action: 'start',
        reason: null,
        actor_id: actorUserId,
      });
    });

    return this.get(id, scope);
  }

  async pick(
    id: string,
    lineId: string,
    dto: PickLineDto,
    scope: DataScope,
    actorUserId: string,
    assignments: AuthorizationAssignment[] = [],
  ): Promise<OrderDetail> {
    const order = await this.requireInScope(id, scope);

    if (order.status !== 'in_progress' || order.committed_at) {
      throw badState(
        'INVALID_ORDER_STATE',
        'The pick list can be changed only before the commit.',
        order.status,
      );
    }

    /* X1_REMAINING (BR-PRD-02): a by-hand batch choice needs its own permission */
    if (dto.batches !== undefined && dto.batches.length > 0) {
      if (
        !hasPermissionForBranch(
          assignments,
          'prd.pick.override',
          order.branch_id,
        )
      ) {
        throw new ForbiddenException({
          code: 'PICK_OVERRIDE_NOT_ALLOWED',
          message:
            "Permission 'prd.pick.override' is required to choose the batches of a pick by hand.",
        });
      }
    }

    /* X1_REMAINING: a wrong line id is a 404 BEFORE any PIN attempt is logged */
    if (
      !(await this.repository.findPickLine(this.repository.knex, id, lineId))
    ) {
      throw new NotFoundException({
        code: 'PICK_LINE_NOT_FOUND',
        message: 'Pick line was not found.',
      });
    }

    const pickedBy = dto.picked_by ?? actorUserId;

    if (!(await this.repository.userExists(this.repository.knex, pickedBy))) {
      throw new UnprocessableEntityException({
        code: 'PICKED_BY_NOT_FOUND',
        message: 'The user who picked this line was not found.',
      });
    }

    /*
     * Q2 - BR-PRD-12: the one who picked confirms with their own PIN. Always
     * needed when picking for somebody else (shared device); for the
     * signed-in user it follows the require_pick_pin setting (default on).
     */
    const settings = await this.settings.effective(
      this.repository.knex,
      order.branch_id,
    );
    let pinConfirmedAt: Date | null = null;

    if (pickedBy !== actorUserId || settings.require_pick_pin) {
      if (!dto.pin) {
        throw new UnprocessableEntityException({
          code: 'PIN_REQUIRED',
          message: 'The PIN of the user who picked this line is required.',
          picked_by: pickedBy,
        });
      }

      await this.pinService.confirm({
        order_id: id,
        branch_id: order.branch_id,
        picked_by: pickedBy,
        pin: dto.pin,
        actor_id: actorUserId,
      });
      pinConfirmedAt = new Date();
    }

    const warnings: string[] = [];

    await this.repository.knex.transaction(async (trx) => {
      const line = await this.repository.findPickLine(trx, id, lineId);

      if (!line) {
        throw new NotFoundException({
          code: 'PICK_LINE_NOT_FOUND',
          message: 'Pick line was not found.',
        });
      }

      /* X1_REMAINING (BR-PRD-02): validate and remember the batches chosen by hand */
      let override:
        | {
            batches: OverrideBatch[] | null;
            allow_expired: boolean;
            by: string | null;
          }
        | undefined;

      if (dto.batches !== undefined) {
        if (dto.batches.length === 0) {
          override = { batches: null, allow_expired: false, by: null };
        } else {
          const chosen = await this.validateOverride(
            trx,
            order,
            line,
            dto,
            warnings,
          );

          override = {
            batches: chosen,
            allow_expired: dto.allow_expired === true,
            by: actorUserId,
          };

          await this.repository.insertHistory(trx, {
            order_id: id,
            from_status: 'in_progress',
            to_status: 'in_progress',
            action: 'pick_override',
            reason: `${line.inventory_item_id}: ${chosen
              .map((part) => `${part.batch_no} x ${part.qty}`)
              .join(', ')} | ${dto.override_note?.trim() ?? ''}`.slice(0, 500),
            actor_id: actorUserId,
          });
        }
      }

      await this.repository.markPicked(trx, lineId, {
        picked_qty: new Decimal(dto.picked_qty ?? line.required_qty).toFixed(
          MONEY,
        ),
        picked_by: pickedBy,
        override_note: dto.override_note?.trim() || null,
        pin_confirmed_at: pinConfirmedAt,
        ...(override ? { override } : {}),
      });
    });

    const detail = await this.get(id, scope);

    return warnings.length > 0
      ? { ...detail, warnings: [...detail.warnings, ...warnings] }
      : detail;
  }

  /*
   * X1_REMAINING - BR-PRD-02: the cook may take other batches than the FEFO /
   * FIFO suggestion. The batch must belong to the ingredient and have the
   * stock in the order warehouse, must not be blocked, and an expired batch
   * only with allow_expired. A choice that differs from the suggestion needs
   * confirm_deviation and a note; a batch that expires LATER than the first
   * suggested one only adds a non-blocking warning.
   */
  private async validateOverride(
    trx: Knex.Transaction,
    order: OrderRow,
    line: {
      inventory_item_id: string;
      required_qty: string;
      suggested_batches: {
        batch_id: string;
        expiry_date: string;
        qty: string;
      }[];
    },
    dto: PickLineDto,
    warnings: string[],
  ): Promise<OverrideBatch[]> {
    const chosen: OverrideBatch[] = [];
    const seen = new Set<string>();
    const today = await fetchRestaurantToday(trx);
    let total = new Decimal(0);

    for (const part of dto.batches ?? []) {
      if (seen.has(part.batch_id)) {
        throw new UnprocessableEntityException({
          code: 'PICK_BATCH_DUPLICATE',
          message: 'The same batch appears twice.',
          batch_id: part.batch_id,
        });
      }

      seen.add(part.batch_id);

      const batch = await this.repository.batchStock(
        trx,
        part.batch_id,
        order.warehouse_id,
      );

      if (!batch || batch.item_id !== line.inventory_item_id) {
        throw new NotFoundException({
          code: 'BATCH_NOT_FOUND',
          message: 'This batch does not exist for this ingredient.',
          batch_id: part.batch_id,
        });
      }

      if (batch.is_blocked) {
        throw new ConflictException({
          code: 'BATCH_BLOCKED',
          message: 'This batch is blocked and cannot be used.',
          batch_id: part.batch_id,
        });
      }

      if (batch.expiry_date < today && dto.allow_expired !== true) {
        throw new UnprocessableEntityException({
          code: 'BATCH_EXPIRED',
          message:
            'This batch is expired. Send allow_expired=true with a note to use it anyway.',
          batch_id: part.batch_id,
          expiry_date: batch.expiry_date,
        });
      }

      const qty = new Decimal(part.qty);

      if (qty.gt(batch.qty)) {
        throw new ConflictException({
          code: 'INSUFFICIENT_BATCH_STOCK',
          message: 'Not enough quantity in this batch in the order warehouse.',
          batch_id: part.batch_id,
          qty_in_batch: new Decimal(batch.qty).toFixed(MONEY),
          qty_requested: qty.toFixed(MONEY),
        });
      }

      total = total.plus(qty);
      chosen.push({
        batch_id: batch.batch_id,
        batch_no: batch.batch_no,
        expiry_date: batch.expiry_date,
        qty: qty.toFixed(MONEY),
      });
    }

    if (total.gt(new Decimal(line.required_qty))) {
      throw new UnprocessableEntityException({
        code: 'PICK_BATCH_QTY_TOO_HIGH',
        message:
          'The chosen batches are more than the quantity this line needs.',
        required_qty: new Decimal(line.required_qty).toFixed(MONEY),
        chosen_qty: total.toFixed(MONEY),
      });
    }

    const suggested = new Map(
      line.suggested_batches.map((part) => [
        part.batch_id,
        new Decimal(part.qty),
      ]),
    );
    const deviates =
      chosen.length !== suggested.size ||
      chosen.some((part) => {
        const wanted = suggested.get(part.batch_id);

        return !wanted || !wanted.eq(part.qty);
      });
    const usesExpired = chosen.some((part) => part.expiry_date < today);

    if (deviates || usesExpired) {
      if (dto.confirm_deviation !== true) {
        throw new ConflictException({
          code: 'PICK_DEVIATION_NOT_CONFIRMED',
          message:
            'The chosen batches differ from the suggestion. Send confirm_deviation=true and a note.',
          suggested_batches: line.suggested_batches,
        });
      }

      if ((dto.override_note?.trim().length ?? 0) < 3) {
        throw new UnprocessableEntityException({
          code: 'OVERRIDE_REASON_REQUIRED',
          message:
            'A note of at least 3 characters is required when the batches differ from the suggestion.',
        });
      }

      const firstSuggested = line.suggested_batches[0]?.expiry_date;
      const expiries = chosen.map((part) => part.expiry_date).sort();
      const latest = expiries[expiries.length - 1];

      if (firstSuggested && latest && latest > firstSuggested) {
        warnings.push(
          `Batch override: a batch that expires later (${latest}) is used before the suggested one (${firstSuggested}).`,
        );
      }
    }

    return chosen;
  }

  /* ------------------------------ commit -------------------------- */

  /*
   * BR-PRD-03: the stock moves here and only here. Delegates to the
   * existing batch production (FEFO, output batch) with an idempotency
   * key derived from the order, so a retry never produces twice.
   */
  async commit(
    id: string,
    dto: CommitProductionOrderDto,
    scope: DataScope,
    actorUserId: string,
  ): Promise<OrderDetail> {
    const order = await this.requireInScope(id, scope);

    if (order.status !== 'in_progress') {
      throw badState(
        'INVALID_ORDER_STATE',
        'Start the order before committing it.',
        order.status,
      );
    }
    if (order.committed_at) {
      return this.get(id, scope);
    }

    const picks = await this.repository.listPickLines(this.repository.knex, id);
    const pending = picks.filter((line) => line.status !== 'picked');

    if (pending.length > 0) {
      if (!dto.allow_unpicked || !dto.notes?.trim()) {
        throw new ConflictException({
          code: 'PICK_LIST_INCOMPLETE',
          message:
            'Complete the pick list, or send allow_unpicked=true with a note.',
          pending_lines: pending.length,
        });
      }
    }

    const batch = await this.productionService.create(
      {
        recipe_id: order.recipe_id,
        warehouse_id: order.warehouse_id,
        planned_qty: Number(order.planned_qty),
        actual_qty: dto.actual_qty,
        expiry_date: dto.expiry_date,
        ...(dto.location_id ? { location_id: dto.location_id } : {}),
        notes: (dto.notes ?? order.notes ?? `Order ${order.order_no}`).slice(
          0,
          500,
        ),
      },
      `prd-order:${id}`,
      scope,
      actorUserId,
      {
        pick_strategy:
          order.pick_strategy ??
          (await this.settings.effective(this.repository.knex, order.branch_id))
            .pick_strategy,
        batch_overrides: await this.repository.overridesOf(
          this.repository.knex,
          id,
        ),
      },
    );

    await this.repository.knex.transaction(async (trx) => {
      const locked = await this.repository.lockOrder(trx, id);

      if (!locked || locked.committed_at) return;

      const variance = this.computeVariance(
        locked.planned_output_base_qty,
        batch.output_base_qty,
      );

      await this.repository.updateOrder(trx, id, {
        production_batch_id: batch.id,
        actual_qty: new Decimal(dto.actual_qty).toFixed(MONEY),
        actual_output_base_qty: new Decimal(batch.output_base_qty).toFixed(
          MONEY,
        ),
        committed_by: actorUserId,
        committed_at: trx.fn.now(),
        variance_qty: variance.variance_qty.toFixed(MONEY),
        variance_pct: variance.variance_pct.toFixed(MONEY),
        yield_pct: variance.yield_pct.toFixed(MONEY),
      });
      await this.repository.copyPickedBy(trx, id, batch.id);
      await this.repository.insertHistory(trx, {
        order_id: id,
        from_status: 'in_progress',
        to_status: 'in_progress',
        action: 'commit',
        reason: null,
        actor_id: actorUserId,
      });
    });

    return this.get(id, scope);
  }

  /* ------------------------------ spoilage ------------------------ */

  async addSpoilage(
    id: string,
    dto: SpoilageDto,
    scope: DataScope,
    actorUserId: string,
  ): Promise<OrderDetail> {
    const order = await this.requireInScope(id, scope);

    if (order.status !== 'in_progress' || !order.committed_at) {
      throw badState(
        'INVALID_ORDER_STATE',
        'Spoilage is recorded on a committed, open order.',
        order.status,
      );
    }

    const db = this.repository.knex;
    const reason = await this.repository.findReason(db, dto.reason_id);

    if (!reason || !reason.is_active) {
      throw new UnprocessableEntityException({
        code: 'VARIANCE_REASON_INVALID',
        message: 'The variance reason was not found or is inactive.',
      });
    }
    if (reason.requires_batch && !dto.batch_id) {
      throw new UnprocessableEntityException({
        code: 'BATCH_LINK_REQUIRED',
        message: 'This reason must be linked to a consumed batch.',
      });
    }

    const consumed = order.production_batch_id
      ? await this.repository.consumedBatches(db, order.production_batch_id)
      : [];
    let itemId = dto.inventory_item_id ?? null;
    let batchId: string | null = null;
    let unitCost = '0';
    let supplierId: string | null = null;
    let maxQty = new Decimal(0);

    if (dto.batch_id) {
      const hit = consumed.find((row) => row.batch_id === dto.batch_id);

      if (!hit) {
        throw new UnprocessableEntityException({
          code: 'BATCH_NOT_CONSUMED_BY_ORDER',
          message: 'The batch was not consumed by this production order.',
        });
      }
      batchId = hit.batch_id;
      itemId = hit.item_id;
      unitCost = hit.unit_cost ?? '0';
      maxQty = new Decimal(hit.qty);
      supplierId =
        (await this.repository.supplierOfBatch(db, hit.batch_id))?.id ?? null;
    } else {
      const hit = consumed.find((row) => row.item_id === itemId);

      if (!itemId || !hit) {
        throw new UnprocessableEntityException({
          code: 'ITEM_NOT_CONSUMED_BY_ORDER',
          message: 'Send an item that this order consumed, or a batch_id.',
        });
      }
      maxQty = consumed
        .filter((row) => row.item_id === itemId)
        .reduce((sum, row) => sum.plus(row.qty), new Decimal(0));
    }

    if (new Decimal(unitCost).lte(0) && itemId) {
      unitCost = await this.repository.itemMovingCost(db, itemId);
    }

    const qty = new Decimal(dto.qty);

    if (qty.gt(maxQty)) {
      throw new UnprocessableEntityException({
        code: 'SPOILAGE_QTY_EXCEEDS_CONSUMED',
        message: 'Spoiled quantity is more than the order consumed.',
        consumed_qty: maxQty.toFixed(MONEY),
      });
    }

    await this.repository.insertSpoilage(db, {
      order_id: id,
      reason_id: dto.reason_id,
      inventory_item_id: itemId,
      batch_id: batchId,
      supplier_id: supplierId,
      qty: qty.toFixed(MONEY),
      unit_cost: new Decimal(unitCost).toFixed(MONEY),
      amount: qty
        .mul(unitCost)
        .toDecimalPlaces(MONEY, Decimal.ROUND_HALF_UP)
        .toFixed(MONEY),
      notes: dto.notes?.trim() || null,
      created_by: actorUserId,
    });

    return this.get(id, scope);
  }

  async removeSpoilage(
    id: string,
    spoilageId: string,
    scope: DataScope,
  ): Promise<OrderDetail> {
    const order = await this.requireInScope(id, scope);

    if (order.status !== 'in_progress') {
      throw badState(
        'INVALID_ORDER_STATE',
        'Spoilage can be removed only while the order is open.',
        order.status,
      );
    }

    const removed = await this.repository.deleteSpoilage(
      this.repository.knex,
      id,
      spoilageId,
    );

    if (removed === 0) {
      throw new NotFoundException({
        code: 'SPOILAGE_NOT_FOUND',
        message: 'Spoilage row was not found.',
      });
    }

    return this.get(id, scope);
  }

  /* ------------------------------ close --------------------------- */

  async close(
    id: string,
    dto: CloseProductionOrderDto,
    scope: DataScope,
    actorUserId: string,
  ): Promise<OrderDetail> {
    await this.requireInScope(id, scope);

    await this.repository.knex.transaction(async (trx) => {
      const order = await this.repository.lockOrder(trx, id);

      if (!order) throw notFound();

      if (order.status !== 'in_progress' || !order.committed_at) {
        throw badState(
          'INVALID_ORDER_STATE',
          'Only a committed, open order can be closed.',
          order.status,
        );
      }

      const facts = await this.varianceOf(trx, order);

      if (!facts) {
        throw new UnprocessableEntityException({
          code: 'ACTUAL_OUTPUT_MISSING',
          message: 'The actual output was not recorded.',
        });
      }

      const reasonId = dto.reason_id ?? order.variance_reason_id;
      const spoilage = await this.repository.listSpoilage(trx, id);

      if (!facts.within && !reasonId) {
        throw new ConflictException({
          code: 'VARIANCE_REASON_REQUIRED',
          message:
            'The variance is outside the tolerance: choose a variance reason before closing.',
          variance_pct: facts.variance.variance_pct.toFixed(MONEY),
          tolerance_pct: facts.tolerance.tolerance_pct,
        });
      }

      const reason = reasonId
        ? await this.repository.findReason(trx, reasonId)
        : undefined;

      if (reasonId && (!reason || !reason.is_active)) {
        throw new UnprocessableEntityException({
          code: 'VARIANCE_REASON_INVALID',
          message: 'The variance reason was not found or is inactive.',
        });
      }
      if (
        reason?.requires_batch &&
        !spoilage.some((row) => row.batch_id !== null)
      ) {
        throw new ConflictException({
          code: 'BATCH_LINK_REQUIRED',
          message:
            'A material-defect reason needs a spoilage row linked to a consumed batch.',
        });
      }

      const batch = facts.batch;
      const planned = new Decimal(order.planned_output_base_qty);
      const shortfall = Decimal.max(planned.minus(facts.actual), 0);
      const unitCost = new Decimal(batch.total_cost).div(planned);
      const shortfallValue = shortfall
        .mul(unitCost)
        .toDecimalPlaces(MONEY, Decimal.ROUND_HALF_UP);
      const spoiledValue = spoilage.reduce(
        (sum, row) => sum.plus(row.amount),
        new Decimal(0),
      );
      const impact = Decimal.max(shortfallValue, spoiledValue);
      const specs: JournalLineSpec[] = spoilage.map((row) => ({
        key: row.gl_mapping_key as MappingKey,
        amount: new Decimal(row.amount),
        label: `Spoiled ${row.item_name}`,
      }));
      const unexplained = impact.minus(spoiledValue);

      if (unexplained.gt(0)) {
        specs.push({
          key: (reason?.gl_mapping_key ?? 'inventory_adjustment') as MappingKey,
          amount: unexplained,
          label: 'Yield shortfall',
        });
      }

      let journalStatus: string | null = null;
      let entryId: string | null = null;

      if (impact.gt(0)) {
        const result = await this.postImpact(trx, order, specs, actorUserId);

        journalStatus = result.status;
        entryId = result.entryId;
        if (entryId) {
          await this.repository.insertJournal(
            trx,
            id,
            entryId,
            'close',
            impact.toFixed(MONEY),
          );
        }
      }

      await this.repository.updateOrder(trx, id, {
        status: 'closed',
        variance_qty: facts.variance.variance_qty.toFixed(MONEY),
        variance_pct: facts.variance.variance_pct.toFixed(MONEY),
        yield_pct: facts.variance.yield_pct.toFixed(MONEY),
        tolerance_pct_snapshot: facts.tolerance.tolerance_pct,
        tolerance_source: facts.tolerance.source,
        within_tolerance: facts.within,
        variance_reason_id: reasonId ?? null,
        variance_note: dto.variance_note?.trim() || order.variance_note,
        financial_impact: impact.toFixed(MONEY),
        journal_status: journalStatus,
        journal_entry_id: entryId,
        closed_by: actorUserId,
        closed_at: trx.fn.now(),
      });
      await this.repository.insertHistory(trx, {
        order_id: id,
        from_status: 'in_progress',
        to_status: 'closed',
        action: 'close',
        reason: dto.variance_note?.trim() || null,
        actor_id: actorUserId,
      });
    });

    return this.get(id, scope);
  }

  /* ------------------------------ reopen -------------------------- */

  async reopen(
    id: string,
    dto: ReasonBodyDto,
    scope: DataScope,
    actorUserId: string,
  ): Promise<OrderDetail> {
    await this.requireInScope(id, scope);

    const reason = dto.reason.trim();

    if (!reason) {
      throw new UnprocessableEntityException({
        code: 'REASON_REQUIRED',
        message: 'Say why the order is reopened.',
      });
    }

    const transfers = await this.repository.listTransfers(
      this.repository.knex,
      id,
    );

    await this.repository.knex.transaction(async (trx) => {
      const order = await this.repository.lockOrder(trx, id);

      if (!order) throw notFound();

      if (order.status !== 'closed') {
        throw badState(
          'INVALID_ORDER_STATE',
          'Only a closed order can be reopened.',
          order.status,
        );
      }

      if (order.journal_entry_id && order.journal_status === 'posted') {
        const reversalId = await this.reverseEntry(
          trx,
          order.journal_entry_id,
          `${order.order_no}: ${reason}`,
          actorUserId,
        );

        await this.repository.insertJournal(
          trx,
          id,
          reversalId,
          'reversal',
          order.financial_impact,
        );
      }

      await this.repository.updateOrder(trx, id, {
        status: 'in_progress',
        journal_status: null,
        journal_entry_id: null,
        financial_impact: '0.0000',
        closed_by: null,
        closed_at: null,
        reopen_count: order.reopen_count + 1,
      });
      await this.repository.insertHistory(trx, {
        order_id: id,
        from_status: 'closed',
        to_status: 'in_progress',
        action: 'reopen',
        reason,
        actor_id: actorUserId,
      });
    });

    const detail = await this.get(id, scope);

    if (transfers.length > 0) detail.warnings.push('LINKED_TRANSFERS_EXIST');

    return detail;
  }

  /* ------------------------------ cancel -------------------------- */

  async cancel(
    id: string,
    dto: ReasonBodyDto,
    scope: DataScope,
    actorUserId: string,
  ): Promise<OrderDetail> {
    await this.requireInScope(id, scope);

    await this.repository.knex.transaction(async (trx) => {
      const order = await this.repository.lockOrder(trx, id);

      if (!order) throw notFound();

      if (
        (order.status !== 'planned' && order.status !== 'in_progress') ||
        order.committed_at
      ) {
        throw badState(
          'INVALID_ORDER_STATE',
          'Only an order that has not consumed stock can be cancelled; reverse a committed batch with POST /recipes/production/:id/reverse.',
          order.status,
        );
      }

      await this.repository.updateOrder(trx, id, {
        status: 'cancelled',
        cancelled_reason: dto.reason.trim(),
      });
      await this.repository.insertHistory(trx, {
        order_id: id,
        from_status: order.status,
        to_status: 'cancelled',
        action: 'cancel',
        reason: dto.reason.trim(),
        actor_id: actorUserId,
      });
    });

    return this.get(id, scope);
  }

  /* ------------------------------ transfers ----------------------- */

  async linkTransfer(
    id: string,
    dto: LinkTransferDto,
    scope: DataScope,
    actorUserId: string,
  ): Promise<OrderDetail> {
    const order = await this.requireInScope(id, scope);

    if (!order.committed_at) {
      throw badState(
        'INVALID_ORDER_STATE',
        'Link a transfer after the order is committed.',
        order.status,
      );
    }

    const transfer = await this.repository.findTransfer(
      this.repository.knex,
      dto.transfer_id,
    );

    if (!transfer) {
      throw new NotFoundException({
        code: 'TRANSFER_NOT_FOUND',
        message: 'Transfer was not found.',
      });
    }
    if (transfer.source_warehouse_id !== order.warehouse_id) {
      throw new UnprocessableEntityException({
        code: 'TRANSFER_WAREHOUSE_MISMATCH',
        message:
          'The transfer must leave the warehouse where the order produced.',
      });
    }

    await this.repository.linkTransfer(
      this.repository.knex,
      id,
      dto.transfer_id,
      actorUserId,
    );

    return this.get(id, scope);
  }

  async unlinkTransfer(
    id: string,
    transferId: string,
    scope: DataScope,
  ): Promise<OrderDetail> {
    await this.requireInScope(id, scope);
    await this.repository.unlinkTransfer(this.repository.knex, id, transferId);

    return this.get(id, scope);
  }

  /* ------------------------------ helpers ------------------------- */

  private async requireInScope(
    id: string,
    scope: DataScope,
  ): Promise<OrderRow> {
    const order = await this.repository.findOrder(this.repository.knex, id);

    if (!order) throw notFound();

    assertBranchInScope(scope, order.branch_id);

    return order;
  }

  /* BR-PRD-04: NUMERIC(18,4), no early rounding */
  private computeVariance(planned: string, actual: string): Variance {
    const p = new Decimal(planned);
    const a = new Decimal(actual);

    return {
      variance_qty: a.minus(p),
      variance_pct: a.minus(p).div(p).mul(100).toDecimalPlaces(MONEY),
      yield_pct: a.div(p).mul(100).toDecimalPlaces(MONEY),
    };
  }

  /*
   * BR-PRD-05: recipe > category > branch > tenant > system (5%).
   */
  async resolveTolerance(
    db: Db,
    recipeIds: string[],
    recipeType: string,
    branchId: string | null,
  ): Promise<ResolvedTolerance> {
    const byRecipe = await this.repository.toleranceFor(
      db,
      'recipe',
      recipeIds,
      null,
    );

    if (byRecipe !== undefined) {
      return { tolerance_pct: byRecipe, source: 'recipe' };
    }

    const byCategory = await this.repository.toleranceFor(
      db,
      'category',
      [],
      recipeType,
    );

    if (byCategory !== undefined) {
      return { tolerance_pct: byCategory, source: 'category' };
    }

    if (branchId) {
      const byBranch = await this.repository.toleranceFor(
        db,
        'branch',
        [branchId],
        null,
      );

      if (byBranch !== undefined) {
        return { tolerance_pct: byBranch, source: 'branch' };
      }
    }

    const byTenant = await this.repository.toleranceFor(db, 'tenant', [], null);

    if (byTenant !== undefined) {
      return { tolerance_pct: byTenant, source: 'tenant' };
    }

    return { tolerance_pct: SYSTEM_TOLERANCE, source: 'system' };
  }

  private async varianceOf(
    db: Db,
    order: OrderRow,
  ): Promise<
    | {
        variance: Variance;
        tolerance: ResolvedTolerance;
        within: boolean;
        actual: string;
        batch: NonNullable<
          Awaited<ReturnType<RecipeProductionOrdersRepository['batchFacts']>>
        >;
      }
    | undefined
  > {
    if (!order.production_batch_id) return undefined;

    const batch = await this.repository.batchFacts(
      db,
      order.production_batch_id,
    );

    if (!batch) return undefined;

    const variance = this.computeVariance(
      order.planned_output_base_qty,
      batch.output_base_qty,
    );
    const ids = [batch.recipe_id];

    if (batch.source_recipe_id) ids.push(batch.source_recipe_id);

    const tolerance = await this.resolveTolerance(
      db,
      ids,
      batch.recipe_type,
      order.branch_id,
    );

    return {
      variance,
      tolerance,
      within: variance.variance_pct.abs().lte(tolerance.tolerance_pct),
      actual: batch.output_base_qty,
      batch,
    };
  }

  /*
   * BR-PRD-08: Dr per reason-category account / Cr inventory. Without a
   * branch book or a mapped account the entry stays pending_gl_mapping and
   * the close is not blocked.
   */
  private async postImpact(
    trx: Knex.Transaction,
    order: OrderRow,
    specs: JournalLineSpec[],
    actorUserId: string,
  ): Promise<{ status: string; entryId: string | null }> {
    const branchId = order.branch_id;

    if (!branchId) return { status: 'pending_gl_mapping', entryId: null };

    try {
      const entryId = await trx.transaction(async (sp) => {
        const grouped = new Map<MappingKey, Decimal>();

        for (const spec of specs) {
          grouped.set(
            spec.key,
            (grouped.get(spec.key) ?? new Decimal(0)).plus(spec.amount),
          );
        }

        const today = await fetchRestaurantToday(sp);
        const lines: {
          account_id: string;
          branch_id: string;
          debit?: string;
          credit?: string;
          description: string;
        }[] = [];
        let total = new Decimal(0);

        for (const [key, amount] of grouped) {
          lines.push({
            account_id: await this.mappings.resolveAccountId(key, branchId, sp),
            branch_id: branchId,
            debit: amount.toFixed(MONEY),
            description: `Production variance ${order.order_no}`,
          });
          total = total.plus(amount);
        }

        lines.push({
          account_id: await this.mappings.resolveAccountId(
            'inventory_food',
            branchId,
            sp,
          ),
          branch_id: branchId,
          credit: total.toFixed(MONEY),
          description: `Production variance ${order.order_no}`,
        });

        const entry = await this.posting.postEntry(
          sp,
          {
            entry_date: today,
            entry_type: 'inventory',
            description: `Production variance ${order.order_no}`,
            source_module: 'prd',
            source_event_id: `order:${order.id}:close:${order.reopen_count}`,
            amounts_in: 'branch_currency',
            lines,
          },
          actorUserId,
        );

        return entry.id;
      });

      return { status: 'posted', entryId };
    } catch {
      return { status: 'pending_gl_mapping', entryId: null };
    }
  }

  /* BR-PRD-14: a reversing entry with debit and credit swapped */
  private async reverseEntry(
    trx: Knex.Transaction,
    entryId: string,
    reason: string,
    actorUserId: string,
  ): Promise<string> {
    const heads = await rawRows<EntryHeadRow>(
      trx,
      `SELECT id, status, has_fx, fx_is_stale
         FROM app.acc_journal_entries WHERE id = ? FOR UPDATE`,
      [entryId],
    );
    const head = heads[0];

    if (!head) {
      throw new NotFoundException({
        code: 'JOURNAL_ENTRY_NOT_FOUND',
        message: 'The closing journal entry was not found.',
      });
    }
    if (head.status === 'reversed') {
      throw new ConflictException({
        code: 'ENTRY_ALREADY_REVERSED',
        message: 'The closing journal entry was already reversed.',
      });
    }

    const lines = await rawRows<EntryLineRow>(
      trx,
      `SELECT account_id, branch_id, debit::text AS debit, credit::text AS credit,
              description, currency_code, original_debit::text AS original_debit,
              original_credit::text AS original_credit, fx_rate::text AS fx_rate,
              fx_snapshot_id
         FROM app.acc_journal_lines WHERE entry_id = ? ORDER BY line_no`,
      [entryId],
    );
    const today = await fetchRestaurantToday(trx);
    const reversal = await this.posting.postEntry(
      trx,
      {
        entry_date: today,
        entry_type: 'reversal',
        description: `Reversal of production variance: ${reason}`.slice(0, 500),
        reverses_entry_id: entryId,
        precomputed_fx: { has_fx: head.has_fx, fx_is_stale: head.fx_is_stale },
        lines: lines.map((line) => ({
          account_id: line.account_id,
          branch_id: line.branch_id,
          debit: line.credit,
          credit: line.debit,
          description: line.description,
          currency_code: line.currency_code,
          original_debit: line.original_credit,
          original_credit: line.original_debit,
          fx_rate: line.fx_rate,
          fx_snapshot_id: line.fx_snapshot_id,
        })),
      },
      actorUserId,
      { skipAccountChecks: true },
    );

    await trx('acc_journal_entries')
      .withSchema('app')
      .where({ id: entryId })
      .update({
        status: 'reversed',
        reversed_by_entry_id: reversal.id,
        reversed_at: trx.fn.now(),
        reversed_by: actorUserId,
        reversal_reason: reason.slice(0, 500),
        updated_at: trx.fn.now(),
        updated_by: actorUserId,
      });

    return reversal.id;
  }
}
