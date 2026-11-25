import { randomUUID } from 'node:crypto';

import { ConflictException, Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import {
  APP,
  dec4,
  notFound,
  rawRows,
  validationError,
} from '../common/quality.util';
import type { CreateMealDto } from '../dto/quality.dto';
import type { CreateDishMealDto } from '../dto/quality-n8.dto';

import { MealsService } from './meals.service';
import type { StaffMeal } from './meals.service';

export interface DishMealResult {
  dish_group_id: string;
  menu_item_id: string;
  menu_item_name: string;
  recipe_version_id: string;
  portions: string;
  status: 'approved' | 'pending_approval';
  total_estimated_cost: string;
  lines: StaffMeal[];
}

interface RecipeLine {
  inventory_item_id: string;
  base_qty: string;
}

/*
 * N8_MISC / FR-QLT-009 - a staff meal / hospitality that is a MENU DISH.
 * The dish is expanded through its approved recipe (gross base quantities,
 * like the availability engine) into one ordinary staff-meal row per
 * ingredient, so FEFO issue, costing, limits and approval are the existing
 * ones. All the rows share a dish_group_id; the daily COUNT limit counts the
 * group once, the monthly VALUE limit counts every row.
 */
@Injectable()
export class DishMealsService {
  constructor(
    private readonly database: DatabaseService,
    private readonly meals: MealsService,
  ) {}

  async create(
    dto: CreateDishMealDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<DishMealResult> {
    assertBranchInScope(scope, dto.branch_id);

    const knex = this.database.getConnection();

    if (dto.client_generated_id) {
      const prior = await knex('qlt_staff_meals')
        .withSchema(APP)
        .where({ client_generated_id: `${dto.client_generated_id}:0` })
        .select<{ dish_group_id: string | null }[]>('dish_group_id')
        .first();

      if (prior?.dish_group_id)
        return this.getGroup(prior.dish_group_id, scope);
    }

    const groupId = randomUUID();

    await knex.transaction(async (trx) => {
      const item = await trx('mnu_items')
        .withSchema(APP)
        .where({ id: dto.menu_item_id })
        .select<{ id: string; name: string }[]>('id', 'name')
        .first();

      if (!item)
        throw notFound('MENU_ITEM_NOT_FOUND', 'Menu item was not found.');

      const recipe = await trx('rcp_recipes as r')
        .withSchema(APP)
        .join('rcp_recipe_versions as v', 'v.id', 'r.current_version_id')
        .where('r.menu_item_id', dto.menu_item_id)
        .where('r.status', 'active')
        .where((b) => {
          void b.whereNull('r.branch_id').orWhere('r.branch_id', dto.branch_id);
        })
        /* the branch copy wins over the head-office recipe */
        .orderByRaw('r.branch_id IS NULL')
        .select<{ version_id: string; yield_qty: string }[]>(
          'v.id as version_id',
          trx.raw('v.yield_qty::text AS yield_qty'),
        )
        .first();

      if (!recipe) {
        throw validationError(
          'The dish has no active recipe, so its consumption cannot be calculated.',
        );
      }

      const lines = await trx('rcp_recipe_ingredients')
        .withSchema(APP)
        .where({ version_id: recipe.version_id, is_optional: false })
        .orderBy('sort_order')
        .select<RecipeLine[]>(
          'inventory_item_id',
          trx.raw('base_qty::text AS base_qty'),
        );

      if (lines.length === 0)
        throw validationError('The dish recipe has no ingredients.');

      const factor = new Decimal(dto.portions).div(recipe.yield_qty);
      const rows = lines
        .map((line) => ({
          item: line.inventory_item_id,
          qty: new Decimal(line.base_qty).times(factor),
        }))
        .filter((row) => row.qty.toDecimalPlaces(4).gt(0));

      if (rows.length === 0)
        throw validationError('The quantity is too small to consume.');

      await trx('qlt_dish_meal_groups')
        .withSchema(APP)
        .insert({
          id: groupId,
          branch_id: dto.branch_id,
          menu_item_id: dto.menu_item_id,
          recipe_version_id: recipe.version_id,
          portions: new Decimal(dto.portions).toFixed(2),
          created_by: user.claims.sub,
        });

      for (const [index, row] of rows.entries()) {
        const mealDto: CreateMealDto = {
          branch_id: dto.branch_id,
          kind: dto.kind,
          employee_id: dto.employee_id,
          warehouse_id: dto.warehouse_id,
          item_id: row.item,
          qty: Number(dec4(row.qty)),
          notes:
            `${item.name} x ${dto.portions}${dto.notes ? ` - ${dto.notes}` : ''}`.slice(
              0,
              500,
            ),
          client_generated_id: dto.client_generated_id
            ? `${dto.client_generated_id}:${index}`
            : undefined,
        };

        await this.meals.createInTx(trx, mealDto, user, scope, groupId);
      }
    });

    return this.getGroup(groupId, scope);
  }

  async getGroup(groupId: string, scope: DataScope): Promise<DishMealResult> {
    const knex = this.database.getConnection();
    const head = await rawRows<{
      id: string;
      menu_item_id: string;
      menu_item_name: string;
      recipe_version_id: string;
      portions: string;
    }>(
      knex,
      `SELECT g.id, g.menu_item_id, m.name AS menu_item_name, g.recipe_version_id, g.portions::text AS portions
         FROM ${APP}.qlt_dish_meal_groups g
         JOIN ${APP}.mnu_items m ON m.id = g.menu_item_id
        WHERE g.id = ?`,
      [groupId],
    );

    if (head.length === 0)
      throw notFound('DISH_MEAL_NOT_FOUND', 'Dish record was not found.');

    const ids = await knex('qlt_staff_meals')
      .withSchema(APP)
      .where({ dish_group_id: groupId })
      .orderBy('created_at')
      .select<{ id: string }[]>('id');
    const lines: StaffMeal[] = [];

    for (const row of ids) lines.push(await this.meals.get(row.id, scope));

    const pending = lines.some((line) => line.status === 'pending_approval');
    const total = lines.reduce(
      (sum, line) => sum.plus(line.cost_value ?? line.estimated_cost),
      new Decimal(0),
    );

    return {
      dish_group_id: groupId,
      menu_item_id: head[0].menu_item_id,
      menu_item_name: head[0].menu_item_name,
      recipe_version_id: head[0].recipe_version_id,
      portions: head[0].portions,
      status: pending ? 'pending_approval' : 'approved',
      total_estimated_cost: dec4(total),
      lines,
    };
  }

  async approve(
    groupId: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<DishMealResult> {
    const group = await this.getGroup(groupId, scope);
    const pending = group.lines.filter(
      (line) => line.status === 'pending_approval',
    );

    if (pending.length === 0) {
      throw new ConflictException({
        code: 'MEAL_NOT_PENDING',
        message: 'Nothing in this record is pending.',
      });
    }

    for (const line of pending) await this.meals.approve(line.id, user, scope);

    return this.getGroup(groupId, scope);
  }

  async reject(
    groupId: string,
    reason: string,
    userId: string,
    scope: DataScope,
  ): Promise<DishMealResult> {
    const group = await this.getGroup(groupId, scope);
    const pending = group.lines.filter(
      (line) => line.status === 'pending_approval',
    );

    if (pending.length === 0) {
      throw new ConflictException({
        code: 'MEAL_NOT_PENDING',
        message: 'Nothing in this record is pending.',
      });
    }

    for (const line of pending)
      await this.meals.reject(line.id, reason, userId, scope);

    return this.getGroup(groupId, scope);
  }

  async voidGroup(
    groupId: string,
    reason: string,
    userId: string,
    scope: DataScope,
  ): Promise<DishMealResult> {
    const group = await this.getGroup(groupId, scope);

    for (const line of group.lines.filter((l) => l.status === 'approved')) {
      await this.meals.voidMeal(line.id, reason, userId, scope);
    }

    return this.getGroup(groupId, scope);
  }
}
