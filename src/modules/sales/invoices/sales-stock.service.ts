import { randomUUID } from 'node:crypto';

import { ConflictException, HttpException, Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { StockMovementsService } from '../../inventory/stock-movements/stock-movements.service';

const APP = 'app';

interface LineInput {
  id: string;
  item_id: string | null;
  qty: string;
  free_qty?: string | null;
  description?: string | null;
}

interface Ingredient {
  id: string;
  name: string;
  uom_id: string;
  qty: Decimal;
}

interface LinkRow {
  id: string;
  invoice_line_id: string;
  inventory_item_id: string;
  warehouse_id: string;
  movement_id: string;
  batch_id: string | null;
  location_id: string | null;
  qty: string;
  total_cost: string | null;
  restocked_qty: string;
}

function errorCode(error: HttpException): string | undefined {
  const body = error.getResponse() as { code?: string } | string;

  return typeof body === 'string' ? undefined : body.code;
}

/*
 * Stock side of a sales invoice. The recipe of each menu item decides
 * which ingredients leave the branch's sales warehouse. Each one is a
 * normal "issue" movement, so costing, FEFO and the cost-of-sales entry
 * (Dr cost of sales / Cr inventory) are the inventory module's.
 */
@Injectable()
export class SalesStockService {
  constructor(private readonly stockMovements: StockMovementsService) {}

  /* the branch's sales warehouse (POS setting), else its only kitchen / general / store one */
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
      .where({ branch_id: branchId, status: 'active', is_active: true })
      .whereIn('warehouse_type', ['child', 'store'])
      .whereIn('storage_kind', ['kitchen_prep', 'general'])
      .select<{ id: string; storage_kind: string }[]>('id', 'storage_kind');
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

  /* ingredients of ONE portion; empty when the menu item has no recipe */
  private async portion(
    trx: Knex.Transaction,
    menuItemId: string,
    branchId: string,
  ): Promise<Ingredient[]> {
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
      .select<
        {
          id: string;
          branch_id: string | null;
          current_version_id: string;
          yield_qty: string;
        }[]
      >(
        'rcp_recipes.id',
        'rcp_recipes.branch_id',
        'rcp_recipes.current_version_id',
        'v.yield_qty',
      );
    const recipe = recipes.find((r) => r.branch_id === branchId) ?? recipes[0];

    if (!recipe) return [];

    const rows = await trx('rcp_recipe_ingredients as g')
      .withSchema(APP)
      .join('inv_items as i', 'i.id', 'g.inventory_item_id')
      .where({
        'g.version_id': recipe.current_version_id,
        'g.is_optional': false,
      })
      .select<
        {
          inventory_item_id: string;
          base_qty: string;
          base_uom_id: string;
          item_name: string;
        }[]
      >(
        'g.inventory_item_id',
        'g.base_qty',
        'i.base_uom_id',
        'i.name as item_name',
      );
    const yieldQty = new Decimal(recipe.yield_qty);

    return rows.map((r) => ({
      id: r.inventory_item_id,
      name: r.item_name,
      uom_id: r.base_uom_id,
      qty: new Decimal(r.base_qty).div(yieldQty),
    }));
  }

  /*
   * Issues the ingredients of every line. The paid quantity and the free
   * quantity are separate movements: the free one is marked (sal_free)
   * so its cost goes to the account the accountant chose.
   */
  async issueForInvoice(
    trx: Knex.Transaction,
    invoice: { id: string; branch_id: string; invoice_no: string },
    lines: LineInput[],
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<number> {
    let warehouseId: string | null = null;
    let count = 0;

    for (const line of lines) {
      if (!line.item_id) continue;

      const ingredients = await this.portion(
        trx,
        line.item_id,
        invoice.branch_id,
      );

      if (ingredients.length === 0) continue;

      warehouseId ??= await this.salesWarehouse(trx, invoice.branch_id);

      const parts = [
        { qty: line.qty, free: false },
        { qty: line.free_qty ?? '0', free: true },
      ];

      for (const part of parts) {
        for (const ingredient of ingredients) {
          const qty = ingredient.qty
            .mul(part.qty)
            .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);

          if (!qty.gt(0)) continue;

          count += await this.issueOne(
            trx,
            invoice,
            line,
            ingredient,
            qty,
            part.free,
            warehouseId,
            user,
            scope,
          );
        }
      }
    }

    return count;
  }

  private async issueOne(
    trx: Knex.Transaction,
    invoice: { id: string; invoice_no: string },
    line: LineInput,
    ingredient: Ingredient,
    qty: Decimal,
    free: boolean,
    warehouseId: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<number> {
    let count = 0;
    const reason = free
      ? `Free goods — Sales invoice ${invoice.invoice_no}`
      : `Sales invoice ${invoice.invoice_no}`;

    try {
      const rows = await this.stockMovements.postDocumentMovement(
        trx,
        {
          item_id: ingredient.id,
          warehouse_id: warehouseId,
          movement_type: 'issue',
          qty: qty.toNumber(),
          uom_id: ingredient.uom_id,
          source_type: free ? 'sal_free' : 'sal_invoice',
          source_ref_id: randomUUID(),
          reason: reason.slice(0, 500),
        },
        user.claims.sub,
        scope,
        user.authorization.assignments,
      );

      for (const row of rows) {
        const located = row as { location_id?: string | null };

        await trx('sal_invoice_line_stock')
          .withSchema(APP)
          .insert({
            invoice_id: invoice.id,
            invoice_line_id: line.id,
            inventory_item_id: ingredient.id,
            warehouse_id: warehouseId,
            movement_id: row.id,
            batch_id: row.batch_id ?? null,
            location_id: located.location_id ?? null,
            qty: new Decimal(row.qty_signed).abs().toFixed(4),
            total_cost:
              row.total_cost === null
                ? null
                : new Decimal(row.total_cost).abs().toFixed(4),
            is_free: free,
          });
        count += 1;
      }
    } catch (error) {
      if (
        error instanceof HttpException &&
        errorCode(error) === 'INSUFFICIENT_STOCK'
      ) {
        throw new ConflictException({
          ...(error.getResponse() as Record<string, unknown>),
          inventory_item_id: ingredient.id,
          item_name: ingredient.name,
          invoice_line_id: line.id,
          line_description: line.description ?? null,
        });
      }

      throw error;
    }

    return count;
  }

  /* a void: puts back everything the invoice issued */
  async reverseForInvoice(
    trx: Knex.Transaction,
    invoiceId: string,
    reason: string,
    actorUserId: string,
  ): Promise<number> {
    const links = await trx('sal_invoice_line_stock')
      .withSchema(APP)
      .where({ invoice_id: invoiceId })
      .whereNull('reversed_at')
      .select<LinkRow[]>('*');

    for (const link of links) {
      /* the part a credit note already put back is not put back twice */
      const reversal = await this.stockMovements.postInternalReversal(
        trx,
        link.movement_id,
        reason.slice(0, 500),
        actorUserId,
      );

      await trx('sal_invoice_line_stock')
        .withSchema(APP)
        .where({ id: link.id })
        .update({
          reversed_movement_id: reversal[0]?.id ?? null,
          reversed_at: new Date(),
        });
    }

    return links.length;
  }

  /*
   * A credit note for goods that came back in good condition: the stock
   * returns at the cost it left with (Dr inventory / Cr cost of sales).
   */
  async restockForCreditNote(
    trx: Knex.Transaction,
    note: { id: string; credit_note_no: string; invoice_id: string },
    noteLines: { invoice_line_id: string; qty: string }[],
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<number> {
    let count = 0;

    for (const noteLine of noteLines) {
      const invoiceLine = await trx('sal_invoice_lines')
        .withSchema(APP)
        .where({ id: noteLine.invoice_line_id })
        .select<{ qty: string }[]>('qty')
        .first();

      if (!invoiceLine) continue;

      const ratio = new Decimal(noteLine.qty).div(invoiceLine.qty);
      const links = await trx('sal_invoice_line_stock')
        .withSchema(APP)
        .where({ invoice_line_id: noteLine.invoice_line_id, is_free: false })
        .whereNull('reversed_at')
        .select<LinkRow[]>('*');

      for (const link of links) {
        const room = new Decimal(link.qty).minus(link.restocked_qty);
        const qty = Decimal.min(
          new Decimal(link.qty)
            .mul(ratio)
            .toDecimalPlaces(4, Decimal.ROUND_HALF_UP),
          room,
        );

        if (!qty.gt(0)) continue;

        const item = await trx('inv_items')
          .withSchema(APP)
          .where({ id: link.inventory_item_id })
          .select<{ base_uom_id: string }[]>('base_uom_id')
          .first();
        const unitCost =
          link.total_cost === null
            ? undefined
            : new Decimal(link.total_cost)
                .div(link.qty)
                .toDecimalPlaces(4, Decimal.ROUND_HALF_UP)
                .toNumber();

        await this.stockMovements.postDocumentMovement(
          trx,
          {
            item_id: link.inventory_item_id,
            warehouse_id: link.warehouse_id,
            movement_type: 'adjustment',
            qty: qty.toNumber(),
            uom_id: item?.base_uom_id,
            batch_id: link.batch_id ?? undefined,
            location_id: link.location_id ?? undefined,
            unit_cost: unitCost,
            source_type: 'sal_return',
            source_ref_id: randomUUID(),
            reason: `Credit note ${note.credit_note_no} — goods returned`.slice(
              0,
              500,
            ),
          },
          user.claims.sub,
          scope,
          user.authorization.assignments,
        );
        await trx('sal_invoice_line_stock')
          .withSchema(APP)
          .where({ id: link.id })
          .update({
            restocked_qty: new Decimal(link.restocked_qty).plus(qty).toFixed(4),
          });
        count += 1;
      }
    }

    return count;
  }
}
