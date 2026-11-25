import {
  ConflictException,
  HttpException,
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
import type { StockMovement } from '../inventory/stock-movements/stock-movements.types';
import { UomConversionService } from '../uom/uom-conversion.service';

import {
  CreateProductionDto,
  ListProductionQueryDto,
  ProductionPreviewQueryDto,
  ReverseProductionDto,
} from './dto/production.dto';
import { RecipeAvailabilityService } from './recipe-availability.service';
import { RecipeBookRepository } from './recipe-book.repository';
import type {
  Recipe,
  RecipeIngredient,
  RecipeVersion,
} from './recipe-book.types';
import type { PickStrategy } from './recipe-production-orders.types';
import { RecipeProductionSettingsService } from './recipe-production-settings.service';
import { RecipeProductionRepository } from './recipe-production.repository';
import type {
  PreviewLine,
  ProductionDetail,
  ProductionList,
  ProductionPreview,
  ProductionWarehouse,
} from './recipe-production.types';
import { RecipesRepository } from './recipes.repository';

type Db = Knex | Knex.Transaction;

const SOURCE_TYPE = 'rcp_production';

interface Plan {
  recipe: Recipe;
  version: RecipeVersion & { yield_uom_code: string };
  warehouse: ProductionWarehouse;
  output: {
    id: string;
    name: string;
    base_uom_id: string;
    base_uom_code: string;
  };
  /* ingredient base qty × factor, rounded to the stock precision */
  lines: { ingredient: RecipeIngredient; qty: Decimal }[];
}

function errorCode(error: HttpException): string | undefined {
  const response = error.getResponse();

  return typeof response === 'object' && response !== null && 'code' in response
    ? ((response as { code?: unknown }).code as string | undefined)
    : undefined;
}

/*
 * RCP B-4a — prep batch production (decision 2026-10-11, option A):
 * the ingredients of the batch leave the warehouse (FEFO) and the
 * prepared product enters it as a new batch, at the cost of what was
 * consumed. Movement type 'production' (decision 2026-10-12).
 */
@Injectable()
export class RecipeProductionService {
  constructor(
    private readonly repository: RecipeProductionRepository,
    private readonly bookRepository: RecipeBookRepository,
    private readonly settingsRepository: RecipesRepository,
    private readonly uomConversionService: UomConversionService,
    private readonly stockMovementsService: StockMovementsService,
    private readonly availabilityService: RecipeAvailabilityService,
    private readonly productionSettings: RecipeProductionSettingsService,
  ) {}

  /*
   * What a batch needs, what the warehouse has, and the estimated cost —
   * nothing is written.
   */
  async preview(
    query: ProductionPreviewQueryDto,
    scope: DataScope,
  ): Promise<ProductionPreview> {
    const db = this.repository.knex;
    const plan = await this.plan(
      db,
      query.recipe_id,
      query.warehouse_id,
      query.planned_qty,
      scope,
    );
    const onHand = await this.repository.onHand(
      db,
      plan.warehouse.id,
      plan.lines.map((line) => line.ingredient.inventory_item_id),
    );
    const costs = await this.bookRepository.itemCosts(
      db,
      plan.lines.map((line) => line.ingredient.inventory_item_id),
    );
    let total = new Decimal(0);
    let canProduce = true;

    const lines: PreviewLine[] = plan.lines.map(({ ingredient, qty }) => {
      const available = new Decimal(
        onHand.get(ingredient.inventory_item_id) ?? 0,
      );
      const shortage = Decimal.max(qty.minus(available), 0);
      const unit = new Decimal(
        costs.find((row) => row.id === ingredient.inventory_item_id)
          ?.moving_avg_cost ?? 0,
      );
      const cost = qty.mul(unit);

      if (shortage.gt(0)) canProduce = false;
      total = total.plus(cost);

      return {
        inventory_item_id: ingredient.inventory_item_id,
        item_name: ingredient.item_name,
        item_sku: ingredient.item_sku,
        is_optional: ingredient.is_optional,
        required_qty: qty.toFixed(4),
        base_uom_code: ingredient.base_uom_code,
        on_hand: available.toFixed(4),
        shortage: shortage.toFixed(4),
        unit_cost: unit.toFixed(4),
        estimated_cost: cost
          .toDecimalPlaces(4, Decimal.ROUND_HALF_UP)
          .toFixed(4),
        cost_missing: unit.lessThanOrEqualTo(0),
      };
    });

    const outputBase = await this.outputBaseQty(plan, query.planned_qty);

    return {
      recipe_id: plan.recipe.id,
      recipe_name: plan.recipe.name,
      recipe_names: plan.recipe.names,
      is_branch_copy: plan.recipe.branch_id !== null,
      version_id: plan.version.id,
      version_no: plan.version.version_no,
      output_item_id: plan.output.id,
      output_item_name: plan.output.name,
      planned_qty: new Decimal(query.planned_qty).toFixed(4),
      qty_uom_id: plan.version.yield_uom_id,
      qty_uom_code: plan.version.yield_uom_code,
      output_base_qty: outputBase.toFixed(4),
      base_uom_code: plan.output.base_uom_code,
      lines,
      estimated_cost: total
        .toDecimalPlaces(4, Decimal.ROUND_HALF_UP)
        .toFixed(4),
      estimated_unit_cost: outputBase.gt(0)
        ? total
            .div(outputBase)
            .toDecimalPlaces(4, Decimal.ROUND_HALF_UP)
            .toFixed(4)
        : '0.0000',
      can_produce: canProduce,
    };
  }

  async create(
    dto: CreateProductionDto,
    clientKey: string | undefined,
    scope: DataScope,
    actorUserId: string,
    options?: {
      pick_strategy?: PickStrategy;
      /*
       * X1_REMAINING (BR-PRD-02): batches the cook chose by hand at pick time,
       * per ingredient item (base quantity). What they do not cover is taken
       * by the pick strategy as usual.
       */
      batch_overrides?: Map<string, { batch_id: string; qty: string }[]>;
    },
  ): Promise<ProductionDetail> {
    const key = clientKey?.trim() || null;

    /*
     * Same Idempotency-Key → the batch already made (no second batch).
     */
    if (key) {
      const existing = await this.repository.findIdByClientKey(
        this.repository.knex,
        key,
      );

      if (existing) return this.get(existing.id, scope);
    }

    const productionId = randomUUID();

    try {
      await this.repository.knex.transaction(async (trx) => {
        const plan = await this.plan(
          trx,
          dto.recipe_id,
          dto.warehouse_id,
          dto.planned_qty,
          scope,
        );
        const today = await fetchRestaurantToday(trx);
        /* Q2: FEFO unless the production settings (or the order) say FIFO */
        const pickStrategy: PickStrategy =
          options?.pick_strategy ??
          (
            await this.productionSettings.effective(
              trx,
              plan.warehouse.branch_id,
            )
          ).pick_strategy;

        if (dto.expiry_date < today) {
          throw new UnprocessableEntityException({
            code: 'INVALID_EXPIRY_DATE',
            message: 'expiry_date cannot be before today.',
          });
        }

        const actual = new Decimal(dto.actual_qty ?? dto.planned_qty);
        const outputBase = (
          await this.outputBaseQty(plan, actual.toNumber())
        ).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);

        if (!outputBase.gt(0)) {
          throw new UnprocessableEntityException({
            code: 'OUTPUT_QTY_TOO_SMALL',
            message: 'The output quantity is too small for the product unit.',
          });
        }

        const productionNo = `PRD-${today.replace(/-/g, '')}-${productionId.slice(0, 6).toUpperCase()}`;
        const reason = `Production ${productionNo}`;
        const lineRows: Record<string, unknown>[] = [];
        let total = new Decimal(0);
        let costComplete = true;

        for (const [index, { ingredient, qty }] of plan.lines.entries()) {
          let rows: StockMovement[] = [];

          try {
            let remaining = qty;

            for (const part of options?.batch_overrides?.get(
              ingredient.inventory_item_id,
            ) ?? []) {
              const take = Decimal.min(new Decimal(part.qty), remaining);

              if (!take.gt(0)) continue;

              rows = rows.concat(
                await this.stockMovementsService.postProductionMovement(
                  trx,
                  {
                    item_id: ingredient.inventory_item_id,
                    warehouse_id: plan.warehouse.id,
                    location_id: null,
                    qty_signed: take.negated().toFixed(4),
                    source_type: SOURCE_TYPE,
                    source_ref_id: productionId,
                    reason,
                    batch_id: part.batch_id,
                  },
                  actorUserId,
                  scope,
                ),
              );
              remaining = remaining.minus(take);
            }

            if (remaining.gt(0) || rows.length === 0) {
              rows = rows.concat(
                await this.stockMovementsService.postProductionMovement(
                  trx,
                  {
                    item_id: ingredient.inventory_item_id,
                    warehouse_id: plan.warehouse.id,
                    location_id: null,
                    qty_signed: remaining.negated().toFixed(4),
                    source_type: SOURCE_TYPE,
                    source_ref_id: productionId,
                    reason,
                    pick_strategy: pickStrategy,
                  },
                  actorUserId,
                  scope,
                ),
              );
            }
          } catch (error) {
            /*
             * Say which ingredient is short.
             */
            if (
              error instanceof HttpException &&
              errorCode(error) === 'INSUFFICIENT_STOCK'
            ) {
              const body = error.getResponse() as Record<string, unknown>;

              throw new ConflictException({
                ...body,
                inventory_item_id: ingredient.inventory_item_id,
                item_name: ingredient.item_name,
              });
            }
            throw error;
          }

          const cost = rows
            .reduce((sum, row) => sum.plus(row.total_cost ?? 0), new Decimal(0))
            .abs();

          if (cost.lessThanOrEqualTo(0)) costComplete = false;
          total = total.plus(cost);
          lineRows.push({
            production_id: productionId,
            inventory_item_id: ingredient.inventory_item_id,
            base_qty: qty.toFixed(4),
            total_cost: cost.toFixed(4),
            sort_order: index,
          });
        }

        const unitCost = total
          .div(outputBase)
          .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
        const [inflow] =
          await this.stockMovementsService.postProductionMovement(
            trx,
            {
              item_id: plan.output.id,
              warehouse_id: plan.warehouse.id,
              location_id: dto.location_id ?? null,
              qty_signed: outputBase.toFixed(4),
              unit_cost_base: unitCost.toFixed(4),
              batch_no: productionNo,
              expiry_date: dto.expiry_date,
              source_type: SOURCE_TYPE,
              source_ref_id: productionId,
              reason,
            },
            actorUserId,
            scope,
          );

        await this.repository.insertBatch(trx, {
          id: productionId,
          production_no: productionNo,
          recipe_id: plan.recipe.id,
          version_id: plan.version.id,
          branch_id: plan.warehouse.branch_id,
          warehouse_id: plan.warehouse.id,
          output_item_id: plan.output.id,
          planned_qty: new Decimal(dto.planned_qty).toFixed(4),
          actual_qty: actual.toFixed(4),
          qty_uom_id: plan.version.yield_uom_id,
          output_base_qty: outputBase.toFixed(4),
          yield_pct: actual
            .div(dto.planned_qty)
            .mul(100)
            .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
            .toFixed(2),
          total_cost: total
            .toDecimalPlaces(4, Decimal.ROUND_HALF_UP)
            .toFixed(4),
          unit_cost: unitCost.toFixed(4),
          cost_complete: costComplete,
          inv_batch_id: inflow?.batch_id ?? null,
          location_id: inflow?.location_id ?? null,
          expiry_date: dto.expiry_date,
          notes: dto.notes?.trim() || null,
          client_key: key,
          produced_by: actorUserId,
        });
        await this.repository.insertLines(trx, lineRows);
      });
    } catch (error) {
      /*
       * Two requests with the same key at the same time: the other one won.
       */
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

    /*
     * B-4b — the batch may put items back on sale (automatic 86).
     */
    this.availabilityService.runInBackground('production');

    return this.get(productionId, scope);
  }

  async get(id: string, scope: DataScope): Promise<ProductionDetail> {
    const db = this.repository.knex;
    const row = await this.repository.findBatch(db, id);

    if (!row) {
      throw new NotFoundException({
        code: 'PRODUCTION_NOT_FOUND',
        message: 'Prepared batch was not found.',
      });
    }

    assertBranchInScope(scope, row.branch_id);

    const settings = await this.settingsRepository.getSettings();
    const warnings: string[] = [];

    if (
      new Decimal(row.yield_pct)
        .minus(100)
        .abs()
        .greaterThan(settings.yield_variance_warning_pts)
    ) {
      warnings.push('YIELD_VARIANCE');
    }
    if (!row.cost_complete) warnings.push('COST_MISSING');

    return {
      ...row,
      currency_code: await this.repository.baseCurrency(db),
      lines: await this.repository.listLines(db, id),
      warnings,
    };
  }

  /*
   * 3.5 — undo a batch made by mistake: the product leaves the warehouse
   * (it must all still be there: 409 OUTPUT_ALREADY_CONSUMED) and the
   * ingredients come back to their batches at their cost.
   */
  async reverse(
    id: string,
    dto: ReverseProductionDto,
    scope: DataScope,
    actorUserId: string,
  ): Promise<ProductionDetail> {
    const reason = dto.reason.trim();

    if (!reason) {
      throw new UnprocessableEntityException({
        code: 'REASON_REQUIRED',
        message: 'Say why the batch is reversed.',
      });
    }

    const current = await this.get(id, scope);

    await this.repository.knex.transaction(async (trx) => {
      const locked = await this.repository.lockBatch(trx, id);

      if (!locked) {
        throw new NotFoundException({
          code: 'PRODUCTION_NOT_FOUND',
          message: 'Prepared batch was not found.',
        });
      }

      if (locked.reversed_at) {
        throw new ConflictException({
          code: 'PRODUCTION_ALREADY_REVERSED',
          message: 'The batch is already reversed.',
        });
      }

      /*
       * BR-PRD-14: a closed order carries a variance entry. It is
       * reversed by reopening the order, which comes first.
       */
      const closedOrder = await trx('prd_orders')
        .withSchema('app')
        .where({ production_batch_id: id, status: 'closed' })
        .select<{ order_no: string }[]>('order_no')
        .first();

      if (closedOrder) {
        throw new ConflictException({
          code: 'ORDER_CLOSED_REOPEN_FIRST',
          message:
            'The production order of this batch is closed; reopen it first.',
          order_no: closedOrder.order_no,
        });
      }

      const text = `Reverse ${current.production_no}: ${reason}`.slice(0, 500);

      for (const movement of await this.repository.productionMovements(
        trx,
        id,
      )) {
        try {
          await this.stockMovementsService.postInternalReversal(
            trx,
            movement.id,
            text,
            actorUserId,
          );
        } catch (error) {
          if (
            new Decimal(movement.qty_signed).gt(0) &&
            error instanceof HttpException &&
            errorCode(error) === 'INSUFFICIENT_STOCK'
          ) {
            throw new ConflictException({
              code: 'OUTPUT_ALREADY_CONSUMED',
              message:
                'Part of the prepared product was already used or moved; the batch cannot be reversed.',
              output_item_id: current.output_item_id,
              output_base_qty: current.output_base_qty,
            });
          }
          throw error;
        }
      }

      await this.repository.markReversed(trx, id, actorUserId, reason);
    });

    this.availabilityService.runInBackground('production');

    return this.get(id, scope);
  }

  async list(
    query: ListProductionQueryDto,
    scope: DataScope,
  ): Promise<ProductionList> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const result = await this.repository.listBatches({
      recipe_id: query.recipe_id,
      warehouse_id: query.warehouse_id,
      branch_id: query.branch_id,
      from: query.from,
      to: query.to,
      scope,
      limit,
      offset: (page - 1) * limit,
    });

    return { ...result, page, limit };
  }

  /* ------------------------------ helpers ------------------------- */

  /*
   * The recipe that applies in this warehouse: a branch has its own copy
   * of a head-office recipe → the copy (decision 2026-10-11 #6).
   */
  private async plan(
    db: Db,
    recipeId: string,
    warehouseId: string,
    plannedQty: number,
    scope: DataScope,
  ): Promise<Plan> {
    const warehouse = await this.repository.findWarehouse(db, warehouseId);

    if (!warehouse) {
      throw new NotFoundException({
        code: 'WAREHOUSE_NOT_FOUND',
        message: 'Warehouse not found',
      });
    }

    assertBranchInScope(scope, warehouse.branch_id);

    let recipe = await this.bookRepository.findRecipe(db, recipeId);

    if (!recipe) {
      throw new NotFoundException({
        code: 'RECIPE_NOT_FOUND',
        message: 'Recipe was not found.',
      });
    }

    if (recipe.recipe_type !== 'prep' || !recipe.output_item_id) {
      throw new UnprocessableEntityException({
        code: 'NOT_PREP_RECIPE',
        message: 'Only prep recipes are prepared in batches.',
      });
    }

    /* the copy makes the same product */
    const outputItemId = recipe.output_item_id;

    if (recipe.branch_id === null && warehouse.branch_id !== null) {
      const copy = await this.bookRepository.findActiveRecipeFor(
        db,
        'output_item_id',
        outputItemId,
        warehouse.branch_id,
      );

      if (copy && copy.status === 'active') recipe = copy;
    } else if (
      recipe.branch_id !== null &&
      recipe.branch_id !== warehouse.branch_id
    ) {
      throw new UnprocessableEntityException({
        code: 'RECIPE_BRANCH_MISMATCH',
        message: 'This branch recipe belongs to another branch.',
      });
    }

    if (recipe.status !== 'active' || !recipe.current_version_id) {
      throw new UnprocessableEntityException({
        code: 'RECIPE_NOT_ACTIVE',
        message: 'The recipe has no approved version yet.',
      });
    }

    const version = await this.bookRepository.findVersion(
      db,
      recipe.id,
      recipe.current_version_id,
    );

    if (!version) {
      throw new NotFoundException({
        code: 'VERSION_NOT_FOUND',
        message: 'Version was not found.',
      });
    }

    const ingredients = await this.bookRepository.listIngredients(db, [
      version.id,
    ]);

    if (ingredients.length === 0) {
      throw new UnprocessableEntityException({
        code: 'RECIPE_EMPTY',
        message: 'The recipe has no ingredients.',
      });
    }

    const output = await this.repository.findItemUnits(db, outputItemId);

    if (!output || output.status !== 'active') {
      throw new UnprocessableEntityException({
        code: 'OUTPUT_ITEM_NOT_FOUND',
        message:
          'The product of this recipe was not found or is archived in the inventory.',
      });
    }

    /*
     * The ingredients make yield_qty of the product: scale them.
     */
    const factor = new Decimal(plannedQty).div(version.yield_qty);
    const lines = ingredients
      .map((ingredient) => ({
        ingredient,
        qty: new Decimal(ingredient.base_qty)
          .mul(factor)
          .toDecimalPlaces(4, Decimal.ROUND_HALF_UP),
      }))
      .filter((line) => line.qty.gt(0));

    return { recipe, version, warehouse, output, lines };
  }

  /*
   * Quantity in the yield unit → product base unit.
   */
  private async outputBaseQty(plan: Plan, qty: number): Promise<Decimal> {
    if (plan.version.yield_uom_id === plan.output.base_uom_id)
      return new Decimal(qty);

    const converted = await this.uomConversionService.convert({
      item_id: plan.output.id,
      from_unit_id: plan.version.yield_uom_id,
      to_unit_id: plan.output.base_uom_id,
      qty,
    });

    return new Decimal(converted.qty_converted);
  }
}
