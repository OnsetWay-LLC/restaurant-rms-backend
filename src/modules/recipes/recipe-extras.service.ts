import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthorizationAssignment } from '../../auth/authorization/authorization.types';
import { hasPermissionForBranch } from '../../auth/authorization/permission-check';

import {
  CreateSubstituteDto,
  ModifierIngredientDto,
  SetModifierIngredientsDto,
} from './dto/recipe.dto';
import { NotificationsService } from '../notifications/notifications.service';

import { RecipeBookRepository } from './recipe-book.repository';
import { RecipeBookService } from './recipe-book.service';
import type { Recipe } from './recipe-book.types';
import type { RecipeViewer } from './recipe-book.service';
import type {
  ModifierIngredients,
  SubstituteRow,
  SubstituteView,
} from './recipe-extras.types';
import { RecipesRepository } from './recipes.repository';

type Assignments = AuthorizationAssignment[];

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === '23505'
  );
}

/*
 * RCP B-3 — modifier option ingredients (decision 2026-10-11) and
 * approved substitutes (FR-RCP-013).
 */
@Injectable()
export class RecipeExtrasService {
  constructor(
    private readonly repository: RecipeBookRepository,
    private readonly bookService: RecipeBookService,
    private readonly settingsRepository: RecipesRepository,
    private readonly notifications: NotificationsService,
  ) {}

  /* ------------------------------ modifier ingredients ------------ */

  async modifierIngredients(optionId: string): Promise<ModifierIngredients> {
    const db = this.repository.knex;
    const option = await this.loadOption(db, optionId);
    const rows = await this.repository.listModifierIngredients(db, optionId);
    let added = new Decimal(0);
    let removed = new Decimal(0);

    const lines = rows.map((row) => {
      const { moving_avg_cost: average, ...rest } = row;
      const unit = new Decimal(average);
      const cost = new Decimal(row.base_qty).mul(unit);

      if (row.direction === 'add') added = added.plus(cost);
      else removed = removed.plus(cost);

      return {
        ...rest,
        unit_cost: unit.toFixed(6),
        line_cost: cost.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4),
        cost_missing: unit.lessThanOrEqualTo(0),
      };
    });

    return {
      modifier_option_id: option.id,
      option_name: option.name,
      group_name: option.group_name,
      lines,
      cost_added: added.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4),
      cost_removed: removed
        .toDecimalPlaces(4, Decimal.ROUND_HALF_UP)
        .toFixed(4),
      net_cost: added
        .minus(removed)
        .toDecimalPlaces(4, Decimal.ROUND_HALF_UP)
        .toFixed(4),
    };
  }

  /*
   * PUT replaces all the lines of the option (like the menu, no versions).
   */
  async setModifierIngredients(
    optionId: string,
    dto: SetModifierIngredientsDto,
    actorUserId: string,
  ): Promise<ModifierIngredients> {
    const keys = dto.lines.map(
      (line) => `${line.inventory_item_id}:${line.direction}`,
    );

    if (new Set(keys).size !== keys.length) {
      throw new UnprocessableEntityException({
        code: 'DUPLICATE_INGREDIENT_LINE',
        message: 'The same item is listed twice with the same direction.',
      });
    }

    await this.repository.knex.transaction(async (trx) => {
      await this.loadOption(trx, optionId);

      const rows = await this.bookService.ingredientRows(
        trx,
        optionId,
        dto.lines.map((line: ModifierIngredientDto) => ({
          inventory_item_id: line.inventory_item_id,
          net_qty: line.net_qty,
          uom_id: line.uom_id,
          shrinkage_pct: line.shrinkage_pct,
        })),
      );

      await this.repository.replaceModifierIngredients(
        trx,
        optionId,
        rows.map((row, index) => ({
          modifier_option_id: optionId,
          inventory_item_id: row.inventory_item_id,
          direction: dto.lines[index]?.direction,
          net_qty: row.net_qty,
          uom_id: row.uom_id,
          shrinkage_pct: row.shrinkage_pct,
          base_qty: row.base_qty,
          updated_by: actorUserId,
        })),
      );
    });

    return this.modifierIngredients(optionId);
  }

  /* ------------------------------ substitutes --------------------- */

  async substitutes(
    recipeId: string,
    viewer?: RecipeViewer,
  ): Promise<SubstituteView[]> {
    const db = this.repository.knex;

    await this.loadRecipe(db, recipeId);

    const view = await this.viewFn(viewer);

    return (await this.repository.listSubstitutes(db, recipeId)).map((row) =>
      view(row),
    );
  }

  /*
   * FR-RCP-013 — the original must be an ingredient of the current or
   * open version. A substitute dearer than the original by more than
   * substitute_approval_pct (kitchen settings), or with no cost to
   * compare, waits for approval.
   */
  async addSubstitute(
    recipeId: string,
    dto: CreateSubstituteDto,
    assignments: Assignments,
    actorUserId: string,
  ): Promise<SubstituteView> {
    if (dto.original_item_id === dto.substitute_item_id) {
      throw new UnprocessableEntityException({
        code: 'INVALID_SUBSTITUTE_SELF_REFERENCE',
        message: 'An item cannot substitute itself.',
      });
    }

    const id = await this.repository.knex.transaction(async (trx) => {
      const recipe = await this.loadWritable(trx, recipeId, assignments);
      const versionIds = [
        recipe.current_version_id,
        (await this.repository.findOpenVersion(trx, recipeId))?.id,
      ].filter((value): value is string => !!value);
      const used = new Set<string>();

      for (const versionId of versionIds) {
        for (const itemId of await this.repository.ingredientItemIds(
          trx,
          versionId,
        ))
          used.add(itemId);
      }

      if (!used.has(dto.original_item_id)) {
        throw new UnprocessableEntityException({
          code: 'NOT_A_RECIPE_INGREDIENT',
          message: 'The original item is not an ingredient of this recipe.',
        });
      }

      const [substitute] = await this.repository.findInventoryItems(trx, [
        dto.substitute_item_id,
      ]);

      if (!substitute || substitute.status !== 'active') {
        throw new UnprocessableEntityException({
          code: 'INGREDIENT_NOT_FOUND',
          message:
            'The substitute was not found or is archived in the inventory.',
        });
      }

      const costs = await this.repository.itemCosts(trx, [
        dto.original_item_id,
        dto.substitute_item_id,
      ]);
      const original = new Decimal(
        costs.find((row) => row.id === dto.original_item_id)?.moving_avg_cost ??
          0,
      );
      const ratio = new Decimal(dto.conversion_ratio ?? 1);
      const replacement = new Decimal(
        costs.find((row) => row.id === dto.substitute_item_id)
          ?.moving_avg_cost ?? 0,
      ).mul(ratio);
      const settings = await this.settingsRepository.getSettings();
      const needsApproval =
        original.lessThanOrEqualTo(0) ||
        replacement.lessThanOrEqualTo(0) ||
        replacement
          .minus(original)
          .div(original)
          .mul(100)
          .greaterThan(settings.substitute_approval_pct);

      try {
        const substituteId = await this.repository.insertSubstitute(trx, {
          recipe_id: recipeId,
          original_item_id: dto.original_item_id,
          substitute_item_id: dto.substitute_item_id,
          conversion_ratio: ratio.toFixed(6),
          status: needsApproval ? 'pending_approval' : 'approved',
          notes: dto.notes?.trim() || null,
          created_by: actorUserId,
          approved_at: needsApproval ? null : new Date(),
        });

        if (needsApproval) {
          await this.notifications.notify(trx, {
            type: 'recipe.substitute_pending',
            params: {
              recipe_name: recipe.name,
              recipe_names: recipe.names,
              original_item_id: dto.original_item_id,
              substitute_item_id: dto.substitute_item_id,
              substitute_item_name: substitute.name,
            },
            entity: {
              kind: 'recipe_substitute',
              id: substituteId,
              label: recipe.name,
            },
            branchId: recipe.branch_id,
            actorUserId,
            recipients: {
              userIds: await this.repository.approverUserIds(
                trx,
                settings.approver_role_codes,
              ),
            },
            excludeUserIds: [actorUserId],
            dedupeKey: `recipe.substitute_pending:${substituteId}`,
          });
        }

        return substituteId;
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new ConflictException({
            code: 'DUPLICATE_SUBSTITUTE',
            message: 'This substitute is already defined for the item.',
          });
        }
        throw error;
      }
    });

    return (await this.viewFn({ assignments, userId: actorUserId }))(
      (await this.repository.findSubstitute(
        this.repository.knex,
        recipeId,
        id,
      )) as SubstituteRow,
    );
  }

  async approveSubstitute(
    recipeId: string,
    substituteId: string,
    assignments: Assignments,
    actorUserId: string,
  ): Promise<SubstituteView> {
    await this.repository.knex.transaction(async (trx) => {
      const recipe = await this.loadRecipe(trx, recipeId);
      const row = await this.loadPendingSubstitute(
        trx,
        recipeId,
        substituteId,
        assignments,
        actorUserId,
      );

      await this.repository.updateSubstitute(trx, substituteId, {
        status: 'approved',
        approved_by: actorUserId,
        approved_at: new Date(),
      });
      await this.notifications.resolve(
        trx,
        { kind: 'recipe_substitute', id: substituteId },
        ['recipe.substitute_pending'],
      );
      await this.notifications.notify(trx, {
        type: 'recipe.substitute_approved',
        params: {
          recipe_name: recipe.name,
          recipe_names: recipe.names,
          substitute_item_name: row.substitute_item_name,
          original_item_name: row.original_item_name,
        },
        entity: {
          kind: 'recipe_substitute',
          id: substituteId,
          label: recipe.name,
        },
        branchId: recipe.branch_id,
        actorUserId,
        recipients: { userIds: [row.created_by] },
        dedupeKey: `recipe.substitute_approved:${substituteId}`,
      });
    });

    return (await this.viewFn({ assignments, userId: actorUserId }))(
      (await this.repository.findSubstitute(
        this.repository.knex,
        recipeId,
        substituteId,
      )) as SubstituteRow,
    );
  }

  /*
   * 3.4 — HQ approvers reject a substitute waiting for approval.
   */
  async rejectSubstitute(
    recipeId: string,
    substituteId: string,
    reason: string,
    assignments: Assignments,
    actorUserId: string,
  ): Promise<SubstituteView> {
    await this.repository.knex.transaction(async (trx) => {
      const recipe = await this.loadRecipe(trx, recipeId);
      const row = await this.loadPendingSubstitute(
        trx,
        recipeId,
        substituteId,
        assignments,
        actorUserId,
      );

      await this.repository.updateSubstitute(trx, substituteId, {
        status: 'rejected',
        rejected_by: actorUserId,
        rejected_at: new Date(),
        rejection_reason: reason.trim(),
      });
      await this.notifications.resolve(
        trx,
        { kind: 'recipe_substitute', id: substituteId },
        ['recipe.substitute_pending'],
      );
      await this.notifications.notify(trx, {
        type: 'recipe.substitute_rejected',
        params: {
          recipe_name: recipe.name,
          recipe_names: recipe.names,
          substitute_item_name: row.substitute_item_name,
          original_item_name: row.original_item_name,
          reason: reason.trim(),
        },
        entity: {
          kind: 'recipe_substitute',
          id: substituteId,
          label: recipe.name,
        },
        branchId: recipe.branch_id,
        actorUserId,
        recipients: { userIds: [row.created_by] },
        dedupeKey: `recipe.substitute_rejected:${substituteId}`,
      });
    });

    return (await this.viewFn({ assignments, userId: actorUserId }))(
      (await this.repository.findSubstitute(
        this.repository.knex,
        recipeId,
        substituteId,
      )) as SubstituteRow,
    );
  }

  async removeSubstitute(
    recipeId: string,
    substituteId: string,
    assignments: Assignments,
    actorUserId?: string,
  ): Promise<SubstituteView[]> {
    await this.repository.knex.transaction(async (trx) => {
      await this.loadWritable(trx, recipeId, assignments);
      await this.loadSubstitute(trx, recipeId, substituteId);
      await this.repository.deleteSubstitute(trx, substituteId);
      await this.notifications.resolve(
        trx,
        { kind: 'recipe_substitute', id: substituteId },
        ['recipe.substitute_pending'],
      );
    });

    return this.substitutes(
      recipeId,
      actorUserId ? { assignments, userId: actorUserId } : undefined,
    );
  }

  /* ------------------------------ helpers ------------------------- */

  /*
   * Q2 - can_approve of a substitute: it waits for approval, the viewer
   * holds an approver role (restaurant level) and did not add it.
   */
  private async viewFn(
    viewer: RecipeViewer | undefined,
  ): Promise<(row: SubstituteRow) => SubstituteView> {
    const settings = await this.settingsRepository.getSettings();
    const viewerId = viewer?.userId ?? null;
    const approver =
      viewer !== undefined &&
      viewer.assignments.some(
        (assignment) =>
          settings.approver_role_codes.includes(assignment.role_code) &&
          assignment.scope_type === 'tenant',
      );

    return (row) =>
      this.substituteView(
        row,
        approver &&
          viewerId !== null &&
          row.status === 'pending_approval' &&
          row.created_by !== viewerId,
      );
  }

  private substituteView(
    row: SubstituteRow,
    canApprove: boolean,
  ): SubstituteView {
    const {
      original_unit_cost: originalUnit,
      substitute_unit_cost: substituteUnit,
      ...rest
    } = row;
    const original = new Decimal(originalUnit);
    const replacement = new Decimal(substituteUnit).mul(row.conversion_ratio);
    const delta = replacement.minus(original);

    return {
      ...rest,
      original_cost: original.toFixed(6),
      substitute_cost: replacement.toFixed(6),
      cost_delta: delta.toFixed(6),
      /* null when either cost is missing (nothing to compare) */
      cost_delta_pct:
        original.greaterThan(0) && replacement.greaterThan(0)
          ? delta.div(original).mul(100).toFixed(2)
          : null,
      usable: row.status === 'approved',
      can_approve: canApprove,
    };
  }

  private async loadOption(db: Knex | Knex.Transaction, id: string) {
    const option = await this.repository.findModifierOption(db, id);

    if (!option) {
      throw new NotFoundException({
        code: 'MODIFIER_OPTION_NOT_FOUND',
        message: 'Modifier option was not found.',
      });
    }

    return option;
  }

  private async loadRecipe(
    db: Knex | Knex.Transaction,
    id: string,
  ): Promise<Recipe> {
    const recipe = await this.repository.findRecipe(db, id);

    if (!recipe)
      throw new NotFoundException({
        code: 'RECIPE_NOT_FOUND',
        message: 'Recipe was not found.',
      });

    return recipe;
  }

  private async loadWritable(
    trx: Knex.Transaction,
    id: string,
    assignments: Assignments,
  ): Promise<Recipe> {
    const recipe = await this.loadRecipe(trx, id);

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

    return recipe;
  }

  /*
   * Decision 2026-10-20 (1.4): HQ approves — an approver role held
   * restaurant-wide; never the person who asked.
   */
  private async loadPendingSubstitute(
    trx: Knex.Transaction,
    recipeId: string,
    substituteId: string,
    assignments: Assignments,
    actorUserId: string,
  ): Promise<SubstituteRow> {
    const row = await this.loadSubstitute(trx, recipeId, substituteId);

    if (row.status !== 'pending_approval') {
      throw new ConflictException({
        code: 'SUBSTITUTE_NOT_PENDING',
        message: 'The substitute is not waiting for approval.',
        status: row.status,
      });
    }

    const settings = await this.settingsRepository.getSettings();
    const approver = assignments.some(
      (assignment) =>
        settings.approver_role_codes.includes(assignment.role_code) &&
        assignment.scope_type === 'tenant',
    );

    if (!approver) {
      throw new ForbiddenException({
        code: 'NOT_RECIPE_APPROVER',
        message:
          'Your role is not allowed to approve recipes (kitchen settings).',
        approver_roles: settings.approver_role_codes,
      });
    }

    if (row.created_by === actorUserId) {
      throw new ForbiddenException({
        code: 'SELF_APPROVAL_FORBIDDEN',
        message: 'You cannot approve or reject your own request.',
      });
    }

    return row;
  }

  private async loadSubstitute(
    trx: Knex.Transaction,
    recipeId: string,
    id: string,
  ): Promise<SubstituteRow> {
    const row = await this.repository.findSubstitute(trx, recipeId, id);

    if (!row) {
      throw new NotFoundException({
        code: 'SUBSTITUTE_NOT_FOUND',
        message: 'Substitute was not found.',
      });
    }

    return row;
  }
}
