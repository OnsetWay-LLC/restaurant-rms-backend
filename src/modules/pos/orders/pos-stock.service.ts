import { randomUUID } from 'node:crypto';

import { ConflictException, HttpException, Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { StockMovementsService } from '../../inventory/stock-movements/stock-movements.service';

import type { OrderLineRow, OrderRow } from './orders.types';

const APP = 'app';

interface RecipeHead {
  id: string;
  current_version_id: string;
  yield_qty: string;
}

interface IngredientRow {
  inventory_item_id: string;
  base_qty: string;
  base_uom_id: string;
  item_name: string;
}

interface LinkRow {
  id: string;
  movement_id: string;
}

interface WarehouseRow {
  id: string;
  storage_kind: string;
}

function errorCode(error: HttpException): string | undefined {
  const body = error.getResponse() as { code?: string } | string;

  return typeof body === 'string' ? undefined : body.code;
}

/*
 * Stock side of selling: the recipe of the menu item decides which
 * ingredients leave which warehouse. Each ingredient is a normal "issue"
 * movement (own idempotency id) so costing, FEFO, batches and the negative
 * stock rule (C1) are the inventory module's, not copied here.
 */
@Injectable()
export class PosStockService {
  constructor(private readonly stockMovements: StockMovementsService) {}

  /* the branch's configured sales warehouse, else its only kitchen/general one */
  async salesWarehouse(
    trx: Knex.Transaction,
    branchId: string,
  ): Promise<string> {
    const setting = await trx('pos_branch_settings')
      .withSchema(APP)
      .where({ branch_id: branchId })
      .select<{ sales_warehouse_id: string | null }[]>('sales_warehouse_id')
      .first();

    if (setting?.sales_warehouse_id) return setting.sales_warehouse_id;

    const candidates = await trx('warehouses')
      .withSchema(APP)
      .where({
        branch_id: branchId,
        status: 'active',
        is_active: true,
        warehouse_type: 'child',
      })
      .whereIn('storage_kind', ['kitchen_prep', 'general'])
      .select<WarehouseRow[]>('id', 'storage_kind');
    const kitchen = candidates.filter((w) => w.storage_kind === 'kitchen_prep');
    const pool = kitchen.length > 0 ? kitchen : candidates;

    if (pool.length !== 1) {
      throw new ConflictException({
        code: 'POS_NO_SALES_WAREHOUSE',
        message:
          'Choose the warehouse this branch sells from (PUT /pos/branch-settings/:branchId).',
        candidates: pool.map((w) => w.id),
      });
    }

    return pool[0].id;
  }

  /* ingredients for ONE portion; empty when the item has no recipe */
  async portion(
    trx: Knex.Transaction,
    menuItemId: string,
    branchId: string,
  ): Promise<{
    ingredients: { id: string; name: string; uom_id: string; qty: Decimal }[];
  }> {
    const recipes = await trx('rcp_recipes')
      .withSchema(APP)
      .join(
        'rcp_recipe_versions as v',
        'v.id',
        'rcp_recipes.current_version_id',
      )
      .where({
        'rcp_recipes.recipe_type': 'menu',
        'rcp_recipes.status': 'active',
        'rcp_recipes.menu_item_id': menuItemId,
      })
      .andWhere((w) => {
        void w
          .where('rcp_recipes.branch_id', branchId)
          .orWhereNull('rcp_recipes.branch_id');
      })
      .select<(RecipeHead & { branch_id: string | null })[]>(
        'rcp_recipes.id',
        'rcp_recipes.branch_id',
        'rcp_recipes.current_version_id',
        'v.yield_qty',
      );
    const recipe = recipes.find((r) => r.branch_id === branchId) ?? recipes[0];

    if (!recipe) return { ingredients: [] };

    const rows = await trx('rcp_recipe_ingredients as g')
      .withSchema(APP)
      .join('inv_items as i', 'i.id', 'g.inventory_item_id')
      .where({
        'g.version_id': recipe.current_version_id,
        'g.is_optional': false,
      })
      .select<IngredientRow[]>(
        'g.inventory_item_id',
        'g.base_qty',
        'i.base_uom_id',
        'i.name as item_name',
      );
    const yieldQty = new Decimal(recipe.yield_qty);

    return {
      ingredients: rows.map((r) => ({
        id: r.inventory_item_id,
        name: r.item_name,
        uom_id: r.base_uom_id,
        qty: new Decimal(r.base_qty).div(yieldQty),
      })),
    };
  }

  /* issues the ingredients of a sent line; returns how many movements */
  async consume(
    trx: Knex.Transaction,
    order: OrderRow,
    line: OrderLineRow,
    quantity: Decimal,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<{ movements: number; has_recipe: boolean }> {
    const { ingredients } = await this.portion(
      trx,
      line.item_id,
      order.branch_id,
    );

    if (ingredients.length === 0) return { movements: 0, has_recipe: false };

    const warehouseId = await this.salesWarehouse(trx, order.branch_id);
    let count = 0;

    for (const ingredient of ingredients) {
      const qty = ingredient.qty
        .mul(quantity)
        .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);

      if (!qty.gt(0)) continue;

      try {
        const rows = await this.stockMovements.postDocumentMovement(
          trx,
          {
            item_id: ingredient.id,
            warehouse_id: warehouseId,
            movement_type: 'issue',
            qty: qty.toNumber(),
            uom_id: ingredient.uom_id,
            source_type: 'pos_sale',
            source_ref_id: randomUUID(),
            reason: `POS order ${order.daily_no} - ${line.name}`.slice(0, 500),
          },
          user.claims.sub,
          scope,
          user.authorization.assignments,
        );

        for (const row of rows) {
          await trx('pos_line_stock_movements')
            .withSchema(APP)
            .insert({
              line_id: line.id,
              movement_id: row.id,
              inventory_item_id: ingredient.id,
              warehouse_id: warehouseId,
              qty: qty.toFixed(4),
              total_cost:
                row.total_cost === null
                  ? null
                  : new Decimal(row.total_cost).abs().toFixed(4),
            });
          count += 1;
        }
      } catch (error) {
        if (
          error instanceof HttpException &&
          errorCode(error) === 'INSUFFICIENT_STOCK'
        ) {
          const body = error.getResponse() as Record<string, unknown>;

          throw new ConflictException({
            ...body,
            inventory_item_id: ingredient.id,
            item_name: ingredient.name,
            menu_item: line.name,
          });
        }

        throw error;
      }
    }

    return { movements: count, has_recipe: true };
  }

  /* puts back what a line took (the food was never made) */
  async returnStock(
    trx: Knex.Transaction,
    lineId: string,
    reason: string,
    user: AuthenticatedUserContext,
  ): Promise<number> {
    const links = await trx('pos_line_stock_movements')
      .withSchema(APP)
      .where({ line_id: lineId, reversible: true })
      .whereNull('reversed_at')
      .select<LinkRow[]>('id', 'movement_id');

    for (const link of links) {
      const reversal = await this.stockMovements.postInternalReversal(
        trx,
        link.movement_id,
        reason.slice(0, 500),
        user.claims.sub,
      );

      await trx('pos_line_stock_movements')
        .withSchema(APP)
        .where({ id: link.id })
        .update({
          reversed_movement_id: reversal[0]?.id ?? null,
          reversed_at: new Date(),
        });
    }

    return links.length;
  }

  /* the food was made: what was issued stays issued */
  async keepStock(trx: Knex.Transaction, lineId: string): Promise<void> {
    await trx('pos_line_stock_movements')
      .withSchema(APP)
      .where({ line_id: lineId })
      .whereNull('reversed_at')
      .update({ reversible: false });
  }
}
