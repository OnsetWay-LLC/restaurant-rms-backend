import { Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import { DatabaseService } from '../../database/database.service';
import { RecipeCostingService } from '../recipes/recipe-costing.service';

import type { ReplaceMarginPoliciesDto } from './dto/promotion.dto';
import type {
  BenefitDef,
  ItemTarget,
  MarginPolicyDef,
  PromoDef,
} from './engine/engine.types';
import { PromotionCompilerService } from './promotion-compiler.service';
import { APP, notFound, unprocessable } from './promotions.common';
import type { Db } from './promotions.common';

export interface ItemRow {
  id: string;
  name: string;
  base_price: string;
  category_id: string;
}

export interface MarginBreachRow {
  item_id: string;
  name: string;
  list_price: string;
  worst_case_price: string;
  cost: string;
  margin_percent: string;
  min_margin_percent: string;
  breach_action: 'block' | 'warn' | 'require_approval';
}

/*
 * FR-PRM-020 — margin protection: the policies (tenant / category / item),
 * the cost of a menu item from the recipes module, and the preventive check
 * that runs before a promotion is published.
 */
@Injectable()
export class PromotionMarginService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly compiler: PromotionCompilerService,
    private readonly costing: RecipeCostingService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* ---------------------------- policies ---------------------------- */

  async loadPolicies(db: Db): Promise<MarginPolicyDef[]> {
    return db('prm_margin_policies')
      .withSchema(APP)
      .select<MarginPolicyDef[]>(
        'scope_type',
        'scope_ref_id',
        'min_margin_percent',
        'breach_action',
      );
  }

  async listPolicies() {
    const items = await this.db()('prm_margin_policies')
      .withSchema(APP)
      .orderBy([{ column: 'scope_type' }, { column: 'id' }])
      .select<MarginPolicyDef[]>(
        'scope_type',
        'scope_ref_id',
        'min_margin_percent',
        'breach_action',
      );

    return { items };
  }

  async replacePolicies(
    dto: ReplaceMarginPoliciesDto,
    user: AuthenticatedUserContext,
  ) {
    const keys = new Set<string>();

    for (const policy of dto.policies) {
      const key = `${policy.scope_type}:${policy.scope_ref_id ?? ''}`;

      if (keys.has(key)) {
        throw unprocessable(
          'PRM_MARGIN_POLICY_DUPLICATE',
          `Policy ${key} is given twice.`,
        );
      }

      keys.add(key);

      if (
        (policy.scope_type === 'tenant') !==
        (policy.scope_ref_id === undefined)
      ) {
        throw unprocessable(
          'PRM_MARGIN_POLICY_INVALID',
          'A tenant policy has no scope_ref_id; a category or item policy needs one.',
        );
      }
    }

    return this.db().transaction(async (trx) => {
      await trx('prm_margin_policies').withSchema(APP).delete();

      if (dto.policies.length > 0) {
        await trx('prm_margin_policies')
          .withSchema(APP)
          .insert(
            dto.policies.map((p) => ({
              scope_type: p.scope_type,
              scope_ref_id: p.scope_ref_id ?? null,
              min_margin_percent: p.min_margin_percent,
              breach_action: p.breach_action,
              updated_by: user.claims.sub,
            })),
          );
      }

      return { policies_count: dto.policies.length };
    });
  }

  pickPolicy(
    policies: MarginPolicyDef[],
    itemId: string,
    categoryId: string,
  ): MarginPolicyDef | null {
    return (
      policies.find(
        (p) => p.scope_type === 'item' && p.scope_ref_id === itemId,
      ) ??
      policies.find(
        (p) => p.scope_type === 'category' && p.scope_ref_id === categoryId,
      ) ??
      policies.find((p) => p.scope_type === 'tenant') ??
      null
    );
  }

  /* ------------------------------ costs ----------------------------- */

  /* current recipe cost per unit; items without a complete recipe are left out */
  async itemCosts(
    itemIds: string[],
    branchId: string | null,
  ): Promise<Record<string, string>> {
    const unique = [...new Set(itemIds)].slice(0, 300);
    const costs: Record<string, string> = {};

    if (unique.length === 0) return costs;

    const recipes = await this.db()('rcp_recipes')
      .withSchema(APP)
      .where({ recipe_type: 'menu', status: 'active' })
      .whereIn('menu_item_id', unique)
      .select<{ id: string; menu_item_id: string; branch_id: string | null }[]>(
        'id',
        'menu_item_id',
        'branch_id',
      );
    const chosen = new Map<string, string>();

    for (const recipe of recipes) {
      const key = recipe.menu_item_id;

      if (recipe.branch_id !== null && recipe.branch_id === branchId) {
        chosen.set(key, recipe.id);
      } else if (recipe.branch_id === null && !chosen.has(key)) {
        chosen.set(key, recipe.id);
      }
    }

    for (const [itemId, recipeId] of chosen) {
      try {
        const cost = await this.costing.recipeCost(recipeId);

        if (cost.cost_complete && !cost.currency_mismatch) {
          costs[itemId] = new Decimal(cost.cost_per_unit).toFixed(4);
        }
      } catch {
        /* no approved version yet: the cost is simply unknown */
      }
    }

    return costs;
  }

  /* --------------------- preventive check (publish) ------------------ */

  private collect(def: PromoDef): {
    items: Set<string>;
    categories: Set<string>;
    all: boolean;
  } {
    const items = new Set<string>();
    const categories = new Set<string>();
    let all = false;
    const add = (target: ItemTarget | null | undefined): void => {
      const i = target?.item_ids ?? [];
      const c = target?.category_ids ?? [];

      if (i.length === 0 && c.length === 0) {
        all = true;

        return;
      }

      i.forEach((x) => items.add(x));
      c.forEach((x) => categories.add(x));
    };

    for (const rule of def.rules) {
      for (const b of rule.benefits) {
        if (b.benefit_type === 'bogo') {
          add(b.params?.buy_scope);
          add(b.params?.get_scope ?? b.params?.buy_scope);
        } else if (b.benefit_type === 'cross_item') {
          add(b.params?.trigger_scope);
          add(b.params?.grant_scope);
        } else if (
          b.benefit_type !== 'points_multiplier' &&
          b.benefit_type !== 'bonus_points' &&
          b.benefit_type !== 'free_delivery'
        ) {
          add(b.target_items);
        }
      }
    }

    if (def.tiers.length > 0) add(def.params.eligible_items);

    for (const slot of def.slots)
      slot.items.forEach((i) => items.add(i.item_id));

    return { items, categories, all };
  }

  /* the share of the list price still charged in the worst case, by benefit */
  private factor(b: BenefitDef, price: Decimal): Decimal | null {
    const v = new Decimal(b.value_numeric);
    const one = new Decimal(1);

    switch (b.benefit_type) {
      case 'percentage_discount':
        return one.minus(v.div(100));
      case 'fixed_amount_discount':
        return price.gt(0)
          ? price.minus(Decimal.min(v, price)).div(price)
          : one;
      case 'fixed_price':
        return price.gt(0) ? Decimal.min(price, v).div(price) : one;
      case 'second_item_discount': {
        const group = b.params?.group_size ?? 2;
        const dq = b.params?.discounted_qty_per_group ?? 1;

        return one.minus(v.div(100).times(dq).div(group));
      }
      case 'bogo': {
        const buy = b.params?.buy_qty ?? 1;
        const get = b.params?.get_qty ?? 1;
        const pct = new Decimal(b.params?.get_discount_percent ?? '100');

        return one.minus(
          pct
            .div(100)
            .times(get)
            .div(buy + get),
        );
      }
      default:
        /* free items and conditional gifts are a promotion expense by design */
        return null;
    }
  }

  async simulate(promotionId: string, branchIds: string[] | undefined) {
    const def = await this.compiler.compile(this.db(), promotionId);

    if (!def)
      throw notFound('PRM_PROMOTION_NOT_FOUND', 'Promotion was not found.');

    const targets = this.collect(def);
    const query = this.db()('mnu_items')
      .withSchema(APP)
      .where({ status: 'active' })
      .select<ItemRow[]>('id', 'name', 'base_price', 'category_id')
      .orderBy('id')
      .limit(500);

    if (!targets.all) {
      const categoryIds = [...targets.categories];
      const itemIds = [...targets.items];

      query.where((b) => {
        if (itemIds.length > 0) void b.orWhereIn('id', itemIds);

        if (categoryIds.length > 0) {
          void b.orWhereRaw(
            `category_id IN (
               WITH RECURSIVE tree AS (
                 SELECT id FROM ${APP}.mnu_categories WHERE id IN (${categoryIds.map(() => '?').join(',')})
                 UNION ALL
                 SELECT c.id FROM ${APP}.mnu_categories c JOIN tree t ON c.parent_category_id = t.id
               )
               SELECT id FROM tree
             )`,
            categoryIds,
          );
        }
      });
    }

    const items = await query;
    const policies = await this.loadPolicies(this.db());
    const costs = await this.itemCosts(
      items.map((i) => i.id),
      branchIds && branchIds.length === 1 ? branchIds[0] : null,
    );
    const breaches: MarginBreachRow[] = [];
    const unknown: string[] = [];
    const benefits = def.rules.flatMap((r) => r.benefits);
    const priceById = new Map(
      items.map((i) => [i.id, new Decimal(i.base_price)]),
    );

    for (const item of items) {
      const price = new Decimal(item.base_price);
      const cost = costs[item.id];

      if (cost === undefined) {
        unknown.push(item.id);
        continue;
      }

      let factor = new Decimal(1);

      for (const b of benefits) {
        const t =
          b.benefit_type === 'bogo' || b.benefit_type === 'cross_item'
            ? null
            : b.target_items;
        const hit =
          !t ||
          ((t.item_ids ?? []).length === 0 &&
            (t.category_ids ?? []).length === 0) ||
          (t.item_ids ?? []).includes(item.id) ||
          (t.category_ids ?? []).includes(item.category_id);
        const f = hit ? this.factor(b, price) : null;

        if (f) factor = factor.times(f);
      }

      for (const tier of def.tiers) {
        const v = new Decimal(tier.value_numeric);

        if (tier.benefit_type === 'percentage_discount') {
          factor = Decimal.min(factor, new Decimal(1).minus(v.div(100)));
        }
      }

      if (def.slots.length > 0 && def.params.bundle_price) {
        const inSlots = def.slots.some((s) =>
          s.items.some((i) => i.item_id === item.id),
        );

        if (inSlots) {
          const total = def.slots.reduce((acc, s) => {
            const top = s.items.reduce(
              (m, i) => Decimal.max(m, priceById.get(i.item_id) ?? 0),
              new Decimal(0),
            );

            return acc.plus(top.times(s.required_qty));
          }, new Decimal(0));

          if (total.gt(0)) {
            factor = Decimal.min(
              factor,
              new Decimal(def.params.bundle_price).div(total),
            );
          }
        }
      }

      const worst = price.times(factor);
      const margin = worst.gt(0)
        ? worst.minus(cost).div(worst).times(100)
        : new Decimal(-100);
      const policy = this.pickPolicy(policies, item.id, item.category_id);

      if (policy && margin.lt(policy.min_margin_percent)) {
        breaches.push({
          item_id: item.id,
          name: item.name,
          list_price: price.toFixed(4),
          worst_case_price: worst.toFixed(4),
          cost,
          margin_percent: margin.toFixed(4),
          min_margin_percent: new Decimal(policy.min_margin_percent).toFixed(4),
          breach_action: policy.breach_action,
        });
      }
    }

    return {
      promotion_id: promotionId,
      items_checked: items.length,
      cost_unknown_count: unknown.length,
      breaches,
      note: 'Worst case on list prices; free items and conditional gifts are a promotion expense and are not margin-checked.',
    };
  }
}
