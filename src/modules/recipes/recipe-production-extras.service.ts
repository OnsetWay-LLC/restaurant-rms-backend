import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { assertBranchInScope } from '../../auth/authorization/data-scope';
import type { DataScope } from '../../auth/authorization/data-scope';
import { fetchRestaurantToday } from '../inventory/batches/batch-status';
import { StockMovementsService } from '../inventory/stock-movements/stock-movements.service';

import {
  CreateReworkDto,
  DecideReworkDto,
  UpdateProductionSettingsDto,
  UpsertReasonDto,
  UpsertToleranceDto,
  YieldTrendQueryDto,
} from './dto/production-orders.dto';
import {
  RecipeProductionOrdersRepository,
  rawRows,
} from './recipe-production-orders.repository';
import { RecipeProductionSettingsService } from './recipe-production-settings.service';
import type {
  ProductionSettings,
  ReworkRow,
  ToleranceRow,
  VarianceReason,
  YieldTrendRow,
} from './recipe-production-orders.types';

const MONEY = 4;
const REWORK_SOURCE = 'prd_rework';

/*
 * K2_PRD — FR-PRD-009 rework / transform, FR-PRD-010 tolerances and
 * settings, FR-PRD-005 reason catalogue, FR-PRD-012 yield trend.
 */
@Injectable()
export class RecipeProductionExtrasService {
  constructor(
    private readonly repository: RecipeProductionOrdersRepository,
    private readonly stockMovements: StockMovementsService,
    private readonly productionSettings: RecipeProductionSettingsService,
  ) {}

  /* ------------------------------ rework -------------------------- */

  async createRework(
    dto: CreateReworkDto,
    scope: DataScope,
    actorUserId: string,
  ): Promise<ReworkRow> {
    const db = this.repository.knex;
    const warehouses = await rawRows<{ branch_id: string | null }>(
      db,
      'SELECT branch_id FROM app.warehouses WHERE id = ?',
      [dto.warehouse_id],
    );

    if (warehouses.length === 0) {
      throw new NotFoundException({
        code: 'WAREHOUSE_NOT_FOUND',
        message: 'Warehouse not found',
      });
    }

    const branchId = warehouses[0].branch_id;

    assertBranchInScope(scope, branchId);

    if (dto.source_item_id === dto.target_item_id) {
      throw new UnprocessableEntityException({
        code: 'REWORK_SAME_ITEM',
        message: 'Source and target items must be different.',
      });
    }
    if (dto.order_id) {
      const order = await this.repository.findOrder(db, dto.order_id);

      if (!order) {
        throw new NotFoundException({
          code: 'PRODUCTION_ORDER_NOT_FOUND',
          message: 'Production order was not found.',
        });
      }
    }

    const cost = await this.repository.itemMovingCost(db, dto.source_item_id);
    const value = new Decimal(dto.source_qty)
      .mul(cost)
      .toDecimalPlaces(MONEY, Decimal.ROUND_HALF_UP);
    const settings = await this.repository.settingsFor(db, branchId);
    const needsApproval = value.gt(settings.rework_approval_threshold);
    const id = randomUUID();
    const today = await fetchRestaurantToday(db);

    await db.transaction(async (trx) => {
      await this.repository.insertRework(trx, {
        id,
        rework_no: `RW-${today.replace(/-/g, '')}-${id.slice(0, 6).toUpperCase()}`,
        order_id: dto.order_id ?? null,
        branch_id: branchId,
        warehouse_id: dto.warehouse_id,
        source_item_id: dto.source_item_id,
        target_item_id: dto.target_item_id,
        source_qty: new Decimal(dto.source_qty).toFixed(MONEY),
        target_qty: new Decimal(dto.target_qty).toFixed(MONEY),
        expiry_date: dto.expiry_date,
        location_id: dto.location_id ?? null,
        value_amount: value.toFixed(MONEY),
        threshold_snapshot: new Decimal(
          settings.rework_approval_threshold,
        ).toFixed(MONEY),
        status: 'pending_approval',
        reason: dto.reason.trim(),
        requested_by: actorUserId,
      });

      if (!needsApproval) {
        await this.applyRework(trx, id, scope, actorUserId, null);
      }
    });

    return this.requireRework(id);
  }

  async decideRework(
    id: string,
    approve: boolean,
    dto: DecideReworkDto,
    scope: DataScope,
    actorUserId: string,
  ): Promise<ReworkRow> {
    await this.repository.knex.transaction(async (trx) => {
      const rework = await this.repository.findRework(trx, id, true);

      if (!rework) {
        throw new NotFoundException({
          code: 'REWORK_NOT_FOUND',
          message: 'Rework was not found.',
        });
      }

      assertBranchInScope(scope, rework.branch_id);

      if (rework.status !== 'pending_approval') {
        throw new ConflictException({
          code: 'REWORK_NOT_PENDING',
          message: 'The rework was already decided.',
          status: rework.status,
        });
      }

      if (approve) {
        await this.applyRework(
          trx,
          id,
          scope,
          actorUserId,
          dto.note?.trim() || null,
        );
      } else {
        await this.repository.decideRework(
          trx,
          id,
          'rejected',
          actorUserId,
          dto.note?.trim() || null,
        );
      }
    });

    return this.requireRework(id);
  }

  listReworks(filters: {
    order_id?: string;
    status?: string;
  }): Promise<ReworkRow[]> {
    return this.repository.listReworks(this.repository.knex, filters);
  }

  async getRework(id: string, scope: DataScope): Promise<ReworkRow> {
    const rework = await this.requireRework(id);

    assertBranchInScope(scope, rework.branch_id);

    return rework;
  }

  /*
   * Stock out of the source item (FEFO) and in as the target item at the
   * value that left; BR-PRD-10: the value is recovered, not income.
   */
  private async applyRework(
    trx: Knex.Transaction,
    id: string,
    scope: DataScope,
    actorUserId: string,
    note: string | null,
  ): Promise<void> {
    const rework = await this.repository.findRework(trx, id, true);

    if (!rework) return;

    const reason = `Rework ${rework.rework_no}`;
    const strategy = (
      await this.productionSettings.effective(trx, rework.branch_id)
    ).pick_strategy;
    const rows = await this.stockMovements.postProductionMovement(
      trx,
      {
        item_id: rework.source_item_id,
        warehouse_id: rework.warehouse_id,
        location_id: null,
        qty_signed: new Decimal(rework.source_qty).negated().toFixed(MONEY),
        source_type: REWORK_SOURCE,
        source_ref_id: id,
        reason,
        pick_strategy: strategy,
      },
      actorUserId,
      scope,
    );
    const consumed = rows
      .reduce((sum, row) => sum.plus(row.total_cost ?? 0), new Decimal(0))
      .abs();
    const value = consumed.gt(0) ? consumed : new Decimal(rework.value_amount);
    const unitCost = value
      .div(rework.target_qty)
      .toDecimalPlaces(MONEY, Decimal.ROUND_HALF_UP);

    await this.stockMovements.postProductionMovement(
      trx,
      {
        item_id: rework.target_item_id,
        warehouse_id: rework.warehouse_id,
        location_id: rework.location_id,
        qty_signed: new Decimal(rework.target_qty).toFixed(MONEY),
        unit_cost_base: unitCost.toFixed(MONEY),
        batch_no: rework.rework_no,
        expiry_date: rework.expiry_date,
        source_type: REWORK_SOURCE,
        source_ref_id: id,
        reason,
      },
      actorUserId,
      scope,
    );
    await trx('prd_reworks')
      .withSchema('app')
      .where({ id })
      .update({ value_amount: value.toFixed(MONEY) });
    await this.repository.decideRework(trx, id, 'applied', actorUserId, note);
  }

  private async requireRework(id: string): Promise<ReworkRow> {
    const rework = await this.repository.findRework(this.repository.knex, id);

    if (!rework) {
      throw new NotFoundException({
        code: 'REWORK_NOT_FOUND',
        message: 'Rework was not found.',
      });
    }

    return rework;
  }

  /* ------------------------------ config -------------------------- */

  listReasons(activeOnly: boolean): Promise<VarianceReason[]> {
    return this.repository.listReasons(this.repository.knex, activeOnly);
  }

  async upsertReason(dto: UpsertReasonDto): Promise<VarianceReason[]> {
    await this.repository.upsertReason(this.repository.knex, {
      code: dto.code.trim().toUpperCase(),
      name_ar: dto.name_ar.trim(),
      name_en: dto.name_en.trim(),
      category: dto.category,
      requires_batch: dto.category === 'material_defect',
      gl_mapping_key:
        dto.gl_mapping_key ??
        (dto.category === 'material_defect' || dto.category === 'equipment'
          ? 'waste_expense'
          : 'inventory_adjustment'),
      is_active: dto.is_active ?? true,
    });

    return this.listReasons(false);
  }

  listTolerances(): Promise<ToleranceRow[]> {
    return this.repository.listTolerances(this.repository.knex);
  }

  async upsertTolerance(
    dto: UpsertToleranceDto,
    actorUserId: string,
  ): Promise<ToleranceRow[]> {
    if (
      (dto.scope_type === 'recipe' || dto.scope_type === 'branch') &&
      !dto.scope_ref
    ) {
      throw new UnprocessableEntityException({
        code: 'SCOPE_REF_REQUIRED',
        message: 'scope_ref is required for recipe and branch tolerances.',
      });
    }
    if (dto.scope_type === 'category' && !dto.category_key?.trim()) {
      throw new UnprocessableEntityException({
        code: 'CATEGORY_KEY_REQUIRED',
        message: 'category_key (the recipe type) is required.',
      });
    }

    await this.repository.upsertTolerance(this.repository.knex, {
      scope_type: dto.scope_type,
      scope_ref:
        dto.scope_type === 'recipe' || dto.scope_type === 'branch'
          ? (dto.scope_ref ?? null)
          : null,
      category_key:
        dto.scope_type === 'category' ? (dto.category_key ?? null) : null,
      tolerance_pct: new Decimal(dto.tolerance_pct).toFixed(MONEY),
      updated_by: actorUserId,
    });

    return this.listTolerances();
  }

  async deleteTolerance(id: string): Promise<ToleranceRow[]> {
    const removed = await this.repository.deleteTolerance(
      this.repository.knex,
      id,
    );

    if (removed === 0) {
      throw new NotFoundException({
        code: 'TOLERANCE_NOT_FOUND',
        message: 'Tolerance was not found.',
      });
    }

    return this.listTolerances();
  }

  listSettings(): Promise<ProductionSettings[]> {
    return this.repository.listSettings(this.repository.knex);
  }

  async updateSettings(
    dto: UpdateProductionSettingsDto,
    actorUserId: string,
  ): Promise<ProductionSettings[]> {
    if (
      dto.rework_approval_threshold === undefined &&
      dto.pick_strategy === undefined &&
      dto.default_tolerance_pct === undefined &&
      dto.require_pick_pin === undefined
    ) {
      throw new UnprocessableEntityException({
        code: 'NOTHING_TO_UPDATE',
        message: 'At least one setting is required.',
      });
    }

    await this.repository.upsertSettings(
      this.repository.knex,
      dto.branch_id ?? null,
      {
        rework_approval_threshold:
          dto.rework_approval_threshold === undefined
            ? undefined
            : new Decimal(dto.rework_approval_threshold).toFixed(MONEY),
        pick_strategy: dto.pick_strategy,
        require_pick_pin: dto.require_pick_pin,
        default_tolerance_pct:
          dto.default_tolerance_pct === undefined ||
          dto.default_tolerance_pct === null
            ? dto.default_tolerance_pct
            : new Decimal(dto.default_tolerance_pct).toFixed(MONEY),
      },
      actorUserId,
    );

    return this.listSettings();
  }

  /* ------------------------------ report -------------------------- */

  yieldTrend(
    query: YieldTrendQueryDto,
    scope: DataScope,
  ): Promise<YieldTrendRow[]> {
    return this.repository.yieldTrend(this.repository.knex, {
      group_by: query.group_by ?? 'recipe',
      period: query.period ?? 'month',
      branch_id: query.branch_id,
      recipe_id: query.recipe_id,
      from: query.from,
      to: query.to,
      scope,
    });
  }
}
