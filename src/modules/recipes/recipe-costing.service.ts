import {
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { SALES_CHANNELS } from '../menu/menu-config.types';
import type { SalesChannel } from '../menu/menu-config.types';
import { MenuPricingService } from '../menu/menu-pricing.service';
import { MenuRepository } from '../menu/menu.repository';
import { UomConversionService } from '../uom/uom-conversion.service';

import { RecipeBookRepository } from './recipe-book.repository';
import type { Recipe, RecipeVersion } from './recipe-book.types';
import type {
  ChannelFoodCost,
  CostBreakdown,
  CostComparison,
  CostLine,
  CostReport,
  CostReportRow,
  CostSnapshot,
  FoodCostLevel,
  RecipeCost,
} from './recipe-costing.types';
import { RecipesRepository } from './recipes.repository';

type Db = Knex | Knex.Transaction;

/* BR-RCP-04: deeper than this means bad data; stop instead of looping */
const MAX_DEPTH = 6;

function money(value: Decimal): string {
  return value.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);
}

/*
 * RCP B-2 — recipe costing (FR-RCP-008 / 009, BR-RCP-01 / 02).
 * - ingredient cost = gross base quantity × inventory weighted average
 *   cost (moving_avg_cost);
 * - an ingredient that is the product of an active prep recipe is
 *   costed from that recipe (cost tree, bottom up);
 * - cost per unit = total ÷ yield_qty (P3/E1: the same output quantity the
 *   production batch uses to scale the ingredients; total_output_qty is the
 *   measured yield test and is not a costing denominator);
 * - food cost % = cost per portion ÷ selling price, per channel.
 * The cost is computed live on every read (no queue needed); snapshots
 * keep it at approval and on a manual recalculation.
 */
@Injectable()
export class RecipeCostingService {
  constructor(
    private readonly repository: RecipeBookRepository,
    private readonly settingsRepository: RecipesRepository,
    private readonly uomConversionService: UomConversionService,
    private readonly pricingService: MenuPricingService,
    private readonly menuRepository: MenuRepository,
  ) {}

  /*
   * GET /recipes/:id/cost — the current version by default, else the
   * open one; or the given version.
   */
  async recipeCost(id: string, versionId?: string): Promise<RecipeCost> {
    const db = this.repository.knex;
    const recipe = await this.loadRecipe(db, id);
    const targetId =
      versionId ??
      recipe.current_version_id ??
      (await this.repository.findOpenVersion(db, id))?.id;

    if (!targetId) throw this.versionNotFound();

    const version = await this.repository.findVersion(db, id, targetId);

    if (!version) throw this.versionNotFound();

    return this.withFoodCost(
      recipe,
      await this.breakdown(db, recipe, version, 0, []),
    );
  }

  /*
   * 3.3 — food cost of every menu item with an approved recipe, for the
   * head office (branch_id omitted) or one branch (its own copy when it
   * has one, else the head-office recipe; prices of that branch).
   */
  async costReport(filters: {
    branch_id?: string;
    channel: SalesChannel;
    level?: FoodCostLevel;
    sort: 'food_cost_pct' | 'cost_per_unit' | 'name';
  }): Promise<CostReport> {
    const settings = await this.settingsRepository.getSettings();
    const currency = await this.pricingService.currencyContext(
      filters.branch_id ?? null,
    );

    if (filters.branch_id && !currency.branch) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch was not found.',
      });
    }

    const recipes = (
      await this.repository.listRecipes({
        recipe_type: 'menu',
        status: 'active',
      })
    ).filter((recipe) => recipe.menu_item_id && recipe.current_version_id);
    const chosen = new Map<string, (typeof recipes)[number]>();

    for (const recipe of recipes) {
      const key = recipe.menu_item_id as string;

      if (recipe.branch_id === null) {
        if (!chosen.has(key)) chosen.set(key, recipe);
      } else if (filters.branch_id && recipe.branch_id === filters.branch_id) {
        chosen.set(key, recipe);
      }
    }

    const priceCurrency = (
      currency.branch?.currency_code ?? currency.base_currency
    ).toUpperCase();
    const mismatch = priceCurrency !== currency.base_currency;
    const rows: CostReportRow[] = [];

    for (const recipe of chosen.values()) {
      const cost = await this.recipeCost(recipe.id);
      const item = await this.menuRepository.findItem(
        this.menuRepository.knex,
        recipe.menu_item_id as string,
      );
      let price: string | null = null;
      let source: string | null = null;

      if (item && currency.branch) {
        const [effective] = await this.pricingService.resolvePrices(
          [item],
          currency.branch,
          filters.channel,
        );

        price = effective?.price ?? null;
        source = effective?.source ?? null;
      } else if (item) {
        const prices = await this.pricingService.prices(item.id);
        const row = prices.channels.find((c) => c.channel === filters.channel);

        price = item.is_open_price ? null : (row?.effective_price ?? null);
        source = item.is_open_price ? 'open_price' : 'channel';
      }

      let pct: string | null = null;
      let level: FoodCostLevel | null = null;

      if (!mismatch && price !== null && new Decimal(price).greaterThan(0)) {
        const value = new Decimal(cost.cost_per_unit).div(price).mul(100);

        pct = value.toFixed(2);
        level = value.greaterThan(settings.food_cost_critical_pct)
          ? 'critical'
          : value.greaterThan(settings.food_cost_warning_pct)
            ? 'warning'
            : 'ok';
      }

      rows.push({
        recipe_id: recipe.id,
        recipe_name: recipe.name,
        recipe_names: recipe.names,
        is_branch_copy: recipe.branch_id !== null,
        menu_item_id: recipe.menu_item_id as string,
        menu_item_name: recipe.menu_item_name,
        cost_per_unit: cost.cost_per_unit,
        cost_complete: cost.cost_complete,
        price,
        price_source: source,
        food_cost_pct: pct,
        level,
        currency_code: currency.base_currency,
        price_currency_code: priceCurrency,
        currency_mismatch: mismatch,
      });
    }

    const filtered = filters.level
      ? rows.filter((row) => row.level === filters.level)
      : rows;

    filtered.sort((a, b) => {
      if (filters.sort === 'name')
        return (a.menu_item_name ?? '').localeCompare(b.menu_item_name ?? '');
      if (filters.sort === 'cost_per_unit')
        return new Decimal(b.cost_per_unit).comparedTo(a.cost_per_unit);

      const pa = a.food_cost_pct === null ? -1 : Number(a.food_cost_pct);
      const pb = b.food_cost_pct === null ? -1 : Number(b.food_cost_pct);

      return pb - pa;
    });

    return {
      branch_id: filters.branch_id ?? null,
      channel: filters.channel,
      thresholds: {
        warning_pct: settings.food_cost_warning_pct,
        critical_pct: settings.food_cost_critical_pct,
      },
      rows: filtered,
    };
  }

  /*
   * FR-RCP-007 — current approved vs the open (proposed) version.
   */
  async comparison(id: string): Promise<CostComparison> {
    const db = this.repository.knex;
    const recipe = await this.loadRecipe(db, id);
    const open = await this.repository.findOpenVersion(db, id);
    const current = recipe.current_version_id
      ? await this.recipeCost(id, recipe.current_version_id)
      : null;
    const proposed = open ? await this.recipeCost(id, open.id) : null;

    let diff: string | null = null;
    let pct: string | null = null;

    if (current && proposed) {
      const before = new Decimal(current.cost_per_unit);
      const delta = new Decimal(proposed.cost_per_unit).minus(before);

      diff = money(delta);
      pct = before.isZero() ? null : delta.div(before).mul(100).toFixed(2);
    }

    return {
      current,
      proposed,
      cost_per_unit_diff: diff,
      cost_per_unit_diff_pct: pct,
    };
  }

  /*
   * Manual recalculation of the current version (stored as a snapshot).
   */
  async recalculate(id: string, actorUserId: string): Promise<RecipeCost> {
    const db = this.repository.knex;
    const recipe = await this.loadRecipe(db, id);

    if (!recipe.current_version_id) {
      throw new UnprocessableEntityException({
        code: 'NO_APPROVED_VERSION',
        message: 'The recipe has no approved version yet.',
      });
    }

    await this.snapshot(
      db,
      recipe,
      recipe.current_version_id,
      'manual_recalc',
      actorUserId,
    );

    return this.recipeCost(id, recipe.current_version_id);
  }

  async snapshot(
    db: Db,
    recipe: Recipe,
    versionId: string,
    reason: 'approval' | 'manual_recalc',
    actorUserId: string,
  ): Promise<void> {
    const version = await this.repository.findVersion(db, recipe.id, versionId);

    if (!version) throw this.versionNotFound();

    const cost = await this.breakdown(db, recipe, version, 0, []);

    await this.repository.insertSnapshot(db, {
      recipe_id: recipe.id,
      version_id: version.id,
      reason,
      cost_total: cost.cost_total,
      cost_per_unit: cost.cost_per_unit,
      cost_complete: cost.cost_complete,
      breakdown: JSON.stringify(cost),
      computed_by: actorUserId,
    });
  }

  async snapshots(id: string): Promise<CostSnapshot[]> {
    await this.loadRecipe(this.repository.knex, id);

    return this.repository.listSnapshots(id);
  }

  /* ------------------------------ helpers ------------------------- */

  private async breakdown(
    db: Db,
    recipe: Recipe,
    version: RecipeVersion & { yield_uom_code: string },
    depth: number,
    path: string[],
  ): Promise<CostBreakdown> {
    const lines = await this.repository.listIngredients(db, [version.id]);
    const ids = [...new Set(lines.map((line) => line.inventory_item_id))];
    const costs = await this.repository.itemCosts(db, ids);
    const producers = await this.repository.producers(
      db,
      ids,
      recipe.branch_id,
    );
    const warnings: string[] = [];
    const costLines: CostLine[] = [];
    let complete = true;
    let total = new Decimal(0);

    for (const line of lines) {
      const candidates = producers.filter(
        (producer) =>
          producer.output_item_id === line.inventory_item_id &&
          producer.id !== recipe.id,
      );
      /* a branch copy of the prep recipe wins over the head office one */
      const producer =
        candidates.find((candidate) => candidate.branch_id !== null) ??
        candidates[0];

      let unitCost = new Decimal(0);
      let source: CostLine['unit_cost_source'] = 'missing';
      let sub: CostBreakdown | null = null;

      if (
        producer?.current_version_id &&
        depth < MAX_DEPTH &&
        !path.includes(producer.id)
      ) {
        const subVersion = await this.repository.findVersion(
          db,
          producer.id,
          producer.current_version_id,
        );

        if (subVersion) {
          sub = await this.breakdown(db, producer, subVersion, depth + 1, [
            ...path,
            recipe.id,
          ]);

          /* cost per yield unit -> cost per base unit of the product */
          const factor =
            subVersion.yield_uom_id === line.base_uom_id
              ? new Decimal(1)
              : new Decimal(
                  (
                    await this.uomConversionService.convert({
                      item_id: line.inventory_item_id,
                      from_unit_id: subVersion.yield_uom_id,
                      to_unit_id: line.base_uom_id,
                      qty: 1,
                    })
                  ).qty_converted,
                );

          unitCost = factor.isZero()
            ? new Decimal(0)
            : new Decimal(sub.cost_per_unit).div(factor);
          source = 'sub_recipe';

          if (!sub.cost_complete) complete = false;
        }
      }

      if (source === 'missing') {
        const average = new Decimal(
          costs.find((row) => row.id === line.inventory_item_id)
            ?.moving_avg_cost ?? 0,
        );

        if (average.greaterThan(0)) {
          unitCost = average;
          source = 'inventory_average';
        } else {
          complete = false;
        }
      }

      const lineCost = new Decimal(line.base_qty).mul(unitCost);

      total = total.plus(lineCost);
      costLines.push({
        ingredient_id: line.id,
        inventory_item_id: line.inventory_item_id,
        item_name: line.item_name,
        is_optional: line.is_optional,
        base_qty: line.base_qty,
        base_uom_code: line.base_uom_code,
        unit_cost: unitCost
          .toDecimalPlaces(6, Decimal.ROUND_HALF_UP)
          .toFixed(6),
        unit_cost_source: source,
        line_cost: money(lineCost),
        sub_recipe: sub,
      });
    }

    /* FR-RCP-008: an ingredient without a cost yet */
    if (costLines.some((line) => line.unit_cost_source === 'missing'))
      warnings.push('COST_MISSING');
    if (lines.length === 0) warnings.push('NO_INGREDIENTS');

    const output = new Decimal(version.yield_qty);

    return {
      recipe_id: recipe.id,
      recipe_name: recipe.name,
      recipe_names: recipe.names,
      recipe_type: recipe.recipe_type,
      version_id: version.id,
      version_no: version.version_no,
      version_status: version.status,
      output_qty: output.toFixed(4),
      output_uom_code: version.yield_uom_code,
      cost_total: money(total),
      cost_per_unit: money(
        output.isZero() ? new Decimal(0) : total.div(output),
      ),
      cost_complete: complete,
      warnings,
      lines: costLines,
    };
  }

  /*
   * FR-RCP-009 — food cost % per channel price (menu recipes; a branch
   * copy uses the branch prices). Open-price items have no fixed price.
   */
  private async withFoodCost(
    recipe: Recipe,
    cost: CostBreakdown,
  ): Promise<RecipeCost> {
    const settings = await this.settingsRepository.getSettings();
    const thresholds = {
      warning_pct: settings.food_cost_warning_pct,
      critical_pct: settings.food_cost_critical_pct,
    };
    const currency = await this.pricingService.currencyContext(
      recipe.branch_id,
    );
    const money = {
      currency_code: currency.base_currency,
      currency_mismatch: false,
    };

    if (recipe.recipe_type !== 'menu' || !recipe.menu_item_id) {
      return { ...cost, ...money, food_cost: null, thresholds };
    }

    if (
      currency.branch &&
      currency.branch.currency_code.toUpperCase() !== currency.base_currency
    ) {
      return {
        ...cost,
        currency_code: currency.base_currency,
        currency_mismatch: true,
        food_cost: null,
        thresholds,
      };
    }

    const prices = new Map<string, string | null>();

    if (recipe.branch_id && currency.branch) {
      const item = await this.menuRepository.findItem(
        this.menuRepository.knex,
        recipe.menu_item_id,
      );

      for (const channel of SALES_CHANNELS) {
        const [price] = item
          ? await this.pricingService.resolvePrices(
              [item],
              currency.branch,
              channel,
            )
          : [];

        prices.set(channel, price?.price ?? null);
      }
    } else {
      const itemPrices = await this.pricingService.prices(recipe.menu_item_id);

      for (const row of itemPrices.channels) {
        prices.set(
          row.channel,
          itemPrices.is_open_price ? null : row.effective_price,
        );
      }
    }

    const perPortion = new Decimal(cost.cost_per_unit);
    const food: ChannelFoodCost[] = SALES_CHANNELS.map((channel) => {
      const price = prices.get(channel) ?? null;

      if (price === null || new Decimal(price).lessThanOrEqualTo(0)) {
        return { channel, price, food_cost_pct: null, level: null };
      }

      const pct = perPortion.div(price).mul(100);
      let level: FoodCostLevel = 'ok';

      if (pct.greaterThan(settings.food_cost_critical_pct)) level = 'critical';
      else if (pct.greaterThan(settings.food_cost_warning_pct))
        level = 'warning';

      return { channel, price, food_cost_pct: pct.toFixed(2), level };
    });

    return { ...cost, ...money, food_cost: food, thresholds };
  }

  private async loadRecipe(db: Db, id: string): Promise<Recipe> {
    const recipe = await this.repository.findRecipe(db, id);

    if (!recipe) {
      throw new NotFoundException({
        code: 'RECIPE_NOT_FOUND',
        message: 'Recipe was not found.',
      });
    }

    return recipe;
  }

  private versionNotFound(): NotFoundException {
    return new NotFoundException({
      code: 'VERSION_NOT_FOUND',
      message: 'Recipe version was not found.',
    });
  }
}
