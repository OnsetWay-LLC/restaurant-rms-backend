import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationBootstrap,
  OnApplicationShutdown,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthorizationAssignment } from '../../auth/authorization/authorization.types';
import { isBranchInScope } from '../../auth/authorization/data-scope';
import type { DataScope } from '../../auth/authorization/data-scope';
import { hasPermissionForBranch } from '../../auth/authorization/permission-check';
import { MenuAvailabilityService } from '../menu/menu-availability.service';

import { RecipeBookRepository } from './recipe-book.repository';
import type { RecipeIngredient } from './recipe-book.types';
import { RecipeAvailabilityRepository } from './recipe-availability.repository';
import type {
  Auto86RunResult,
  Auto86Trigger,
  BranchCheck,
  MenuRecipeRow,
  MissingIngredient,
  RecipeAvailability,
} from './recipe-availability.types';
import { RecipesRepository } from './recipes.repository';

type Db = Knex | Knex.Transaction;

const FULL_SCOPE: DataScope = {
  all_branches: true,
  branch_ids: [],
  excluded_branch_ids: [],
};

/* the timer looks every minute whether the owner's interval has passed */
const TICK_MS = 60_000;

/*
 * RCP B-4b — automatic 86 (FR-RCP-012 / BR-RCP-09).
 *
 * For every active menu recipe with auto_86_enabled, in every branch
 * (the branch copy when the branch has one): an essential ingredient
 * (not optional) without enough stock for ONE portion, and without an
 * approved substitute in stock, 86's the menu item in that branch
 * through MenuAvailabilityService. When the stock is back, the item
 * goes back on sale — only if this check 86'd it (a manual 86 is left
 * alone).
 *
 * Runs every `auto_86_interval_minutes` (kitchen settings), after each
 * prepared batch, and on demand.
 */
@Injectable()
export class RecipeAvailabilityService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(RecipeAvailabilityService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly repository: RecipeAvailabilityRepository,
    private readonly bookRepository: RecipeBookRepository,
    private readonly settingsRepository: RecipesRepository,
    private readonly menuAvailabilityService: MenuAvailabilityService,
  ) {}

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /*
   * Runs the check without failing the caller (after a prepared batch).
   */
  runInBackground(trigger: Auto86Trigger): void {
    void this.run(trigger).catch((error: unknown) => {
      this.logger.error(`Auto 86 check failed (${trigger}): ${String(error)}`);
    });
  }

  async run(trigger: Auto86Trigger): Promise<Auto86RunResult> {
    const result: Auto86RunResult = {
      ran: false,
      checked: 0,
      disabled: 0,
      enabled: 0,
    };

    if (this.running) return result;
    this.running = true;

    try {
      await this.repository.knex.transaction(async (trx) => {
        /*
         * One check at a time, also across several server instances.
         */
        if (!(await this.repository.tryLock(trx))) return;

        result.ran = true;
        await this.repository.markRun(trx);

        const checks = await this.evaluate(trx);
        const suspensions = await this.repository.openSuspensions(trx);

        for (const check of checks) {
          if (!check.recipe.auto_86_enabled) continue;

          const actor =
            check.recipe.auto_86_updated_by ?? check.recipe.created_by;

          if (!actor) continue;

          result.checked += 1;

          const key = `${check.recipe.menu_item_id}|${check.branch_id}`;
          const open = suspensions.get(key);

          if (check.missing.length > 0 && !open) {
            const names = check.missing
              .map((line) => line.item_name)
              .join(', ');
            const suspension = await this.menuAvailabilityService
              .suspend(
                check.recipe.menu_item_id,
                {
                  branch_id: check.branch_id,
                  reason: `AUTO 86 — out of: ${names}`.slice(0, 200),
                },
                actor,
                FULL_SCOPE,
                check.missing.map((line) => ({
                  inventory_item_id: line.inventory_item_id,
                  item_name: line.item_name,
                })),
              )
              .catch((error: unknown) => {
                /* someone 86'd it in the meantime */
                if (error instanceof ConflictException) return null;
                throw error;
              });

            if (suspension) {
              await this.log(trx, check, 'disabled', suspension.id, trigger);
              result.disabled += 1;
            }
          } else if (check.missing.length === 0 && open?.auto) {
            await this.menuAvailabilityService
              .reset(check.recipe.menu_item_id, open.id, actor, FULL_SCOPE)
              .catch((error: unknown) => {
                /* already back on sale */
                if (error instanceof ConflictException) return null;
                throw error;
              });
            await this.log(trx, check, 'enabled', open.id, trigger);
            result.enabled += 1;
          }
        }
      });
    } finally {
      this.running = false;
    }

    return result;
  }

  async availability(
    recipeId: string,
    scope: DataScope,
  ): Promise<RecipeAvailability> {
    const db = this.repository.knex;
    const recipe = await this.loadMenuRecipe(db, recipeId);
    const settings = await this.settingsRepository.getSettings();
    const menuItemId = recipe.menu_item_id as string;
    const checks = (await this.evaluate(db, menuItemId)).filter(
      (check) =>
        isBranchInScope(scope, check.branch_id) &&
        (recipe.branch_id === null || check.recipe.id === recipe.id),
    );
    const suspensions = await this.repository.openSuspensions(db);
    const itemNames = await this.repository.menuItemNames(db, menuItemId);
    const itemNameMap =
      checks[0]?.recipe.menu_item_names &&
      Object.keys(checks[0].recipe.menu_item_names).length > 0
        ? checks[0].recipe.menu_item_names
        : (itemNames?.names ?? {});
    /* the plain name column can be empty when the item only has translated names */
    const itemName =
      checks[0]?.recipe.menu_item_name ||
      itemNames?.name ||
      itemNameMap.en ||
      itemNameMap.ar ||
      Object.values(itemNameMap)[0] ||
      '';

    return {
      recipe_id: recipe.id,
      recipe_name: recipe.name,
      recipe_names: recipe.names ?? {},
      menu_item_id: menuItemId,
      menu_item_name: itemName,
      menu_item_names: itemNameMap,
      auto_86_enabled: recipe.auto_86_enabled,
      auto_86_updated_by: recipe.auto_86_updated_by,
      auto_86_updated_at: recipe.auto_86_updated_at,
      interval_minutes: settings.auto_86_interval_minutes,
      last_run_at: settings.auto_86_last_run_at,
      branches: checks.map((check) => {
        const open = suspensions.get(`${menuItemId}|${check.branch_id}`);

        return {
          branch_id: check.branch_id,
          branch_name: check.branch_name,
          recipe_id: check.recipe.id,
          is_branch_copy: check.is_branch_copy,
          auto_86_enabled: check.recipe.auto_86_enabled,
          can_make: check.missing.length === 0,
          missing: check.missing,
          suspended: !!open,
          suspended_by_auto: !!open?.auto,
          suspension_reason: open?.reason ?? null,
        };
      }),
      recent_events: await this.repository.recentLog(
        db,
        [...new Set([recipe.id, ...checks.map((check) => check.recipe.id)])],
        10,
      ),
    };
  }

  /*
   * Turning it off puts back on sale what this check 86'd for the recipe.
   */
  async setAuto86(
    recipeId: string,
    enabled: boolean,
    assignments: AuthorizationAssignment[],
    actorUserId: string,
    scope: DataScope,
  ): Promise<RecipeAvailability> {
    const db = this.repository.knex;
    const recipe = await this.loadMenuRecipe(db, recipeId);

    if (
      !hasPermissionForBranch(
        assignments,
        'rcp.recipe.update',
        recipe.branch_id,
      )
    ) {
      throw new ForbiddenException({
        code: 'RECIPE_SCOPE_DENIED',
        message: 'You cannot change this recipe.',
      });
    }

    if (recipe.status === 'archived') {
      throw new ConflictException({
        code: 'RECIPE_ARCHIVED',
        message: 'The recipe is archived.',
      });
    }

    await this.repository.setAuto86(db, recipe.id, enabled, actorUserId);

    if (!enabled) {
      const suspensions = await this.repository.openSuspensions(db);
      const checks = (
        await this.evaluate(db, recipe.menu_item_id as string)
      ).filter((check) => check.recipe.id === recipe.id);

      for (const check of checks) {
        const open = suspensions.get(
          `${recipe.menu_item_id}|${check.branch_id}`,
        );

        if (!open?.auto) continue;

        await this.menuAvailabilityService
          .reset(
            recipe.menu_item_id as string,
            open.id,
            actorUserId,
            FULL_SCOPE,
          )
          .catch((error: unknown) => {
            if (error instanceof ConflictException) return null;
            throw error;
          });
        await this.log(db, check, 'enabled', open.id, 'setting');
      }
    } else {
      await this.run('setting');
    }

    return this.availability(recipe.id, scope);
  }

  /* ------------------------------ helpers ------------------------- */

  private async tick(): Promise<void> {
    try {
      const settings = await this.settingsRepository.getSettings();
      const last = settings.auto_86_last_run_at
        ? new Date(settings.auto_86_last_run_at).getTime()
        : 0;

      if (Date.now() - last < settings.auto_86_interval_minutes * 60_000)
        return;

      await this.run('schedule');
    } catch (error) {
      this.logger.error(`Auto 86 scheduled check failed: ${String(error)}`);
    }
  }

  /*
   * Every menu item × branch with the recipe that applies there and the
   * essential ingredients missing for one portion.
   */
  private async evaluate(db: Db, menuItemId?: string): Promise<BranchCheck[]> {
    const [branches, recipes] = await Promise.all([
      this.repository.activeBranches(db),
      this.repository.menuRecipes(db, menuItemId),
    ]);
    const headOffice = new Map<string, MenuRecipeRow>();
    const copies = new Map<string, MenuRecipeRow>();

    for (const recipe of recipes) {
      if (recipe.branch_id)
        copies.set(`${recipe.menu_item_id}|${recipe.branch_id}`, recipe);
      else headOffice.set(recipe.menu_item_id, recipe);
    }

    const pairs: {
      branch: { id: string; name: string };
      recipe: MenuRecipeRow;
      copy: boolean;
    }[] = [];
    const items = new Set(recipes.map((recipe) => recipe.menu_item_id));

    for (const branch of branches) {
      for (const itemId of items) {
        const copy = copies.get(`${itemId}|${branch.id}`);
        const recipe = copy ?? headOffice.get(itemId);

        if (!recipe || recipe.item_status !== 'active') continue;
        if (recipe.item_branch_id && recipe.item_branch_id !== branch.id)
          continue;

        pairs.push({ branch, recipe, copy: !!copy });
      }
    }

    const used = [...new Set(pairs.map((pair) => pair.recipe))];
    const ingredients = await this.bookRepository.listIngredients(
      db,
      used.map((recipe) => recipe.current_version_id),
    );
    const substitutes = await this.repository.approvedSubstitutes(
      db,
      used.map((recipe) => recipe.id),
    );
    const stock = await this.repository.branchStock(db, [
      ...ingredients.map((line) => line.inventory_item_id),
      ...substitutes.map((row) => row.substitute_item_id),
    ]);
    const onHand = (branchId: string, itemId: string) =>
      new Decimal(stock.get(`${branchId}|${itemId}`) ?? 0);

    return pairs.map(({ branch, recipe, copy }) => {
      const lines = ingredients.filter(
        (line: RecipeIngredient) =>
          line.version_id === recipe.current_version_id && !line.is_optional,
      );
      const missing: MissingIngredient[] = [];

      for (const line of lines) {
        /* one portion = one yield unit of the recipe */
        const need = new Decimal(line.base_qty).div(recipe.yield_qty);
        const have = onHand(branch.id, line.inventory_item_id);

        if (have.greaterThanOrEqualTo(need)) continue;

        const covered = substitutes.some(
          (row) =>
            row.recipe_id === recipe.id &&
            row.original_item_id === line.inventory_item_id &&
            onHand(branch.id, row.substitute_item_id).greaterThanOrEqualTo(
              need.mul(row.conversion_ratio),
            ),
        );

        if (covered) continue;

        missing.push({
          inventory_item_id: line.inventory_item_id,
          item_name: line.item_name,
          base_uom_code: line.base_uom_code,
          required_qty: need
            .toDecimalPlaces(4, Decimal.ROUND_HALF_UP)
            .toFixed(4),
          on_hand: have.toFixed(4),
          shortfall: need
            .minus(have)
            .toDecimalPlaces(4, Decimal.ROUND_HALF_UP)
            .toFixed(4),
        });
      }

      return {
        branch_id: branch.id,
        branch_name: branch.name,
        recipe,
        is_branch_copy: copy,
        missing,
      };
    });
  }

  private async log(
    db: Db,
    check: BranchCheck,
    action: 'disabled' | 'enabled',
    suspensionId: string,
    trigger: Auto86Trigger,
  ): Promise<void> {
    const first = check.missing[0];

    await this.repository.insertLog(db, {
      recipe_id: check.recipe.id,
      branch_id: check.branch_id,
      menu_item_id: check.recipe.menu_item_id,
      action_taken: action,
      suspension_id: suspensionId,
      ingredient_id: first?.inventory_item_id ?? null,
      shortfall_qty: first?.shortfall ?? null,
      missing: JSON.stringify(check.missing),
      trigger,
    });
  }

  private async loadMenuRecipe(db: Db, id: string) {
    const recipe = await this.bookRepository.findRecipe(db, id);

    if (!recipe)
      throw new NotFoundException({
        code: 'RECIPE_NOT_FOUND',
        message: 'Recipe was not found.',
      });

    if (recipe.recipe_type !== 'menu' || !recipe.menu_item_id) {
      throw new UnprocessableEntityException({
        code: 'NOT_MENU_RECIPE',
        message: 'Automatic 86 works on menu recipes.',
      });
    }

    return recipe;
  }
}
