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

import { MenuLocaleService } from '../menu/menu-locale.service';
import { NotificationsService } from '../notifications/notifications.service';
import { assertTrainingGateForVersion } from '../planning/training-gate';
import { UomConversionService } from '../uom/uom-conversion.service';

import {
  BranchCopyDto,
  CreateRecipeDto,
  IngredientDto,
  ListRecipesQueryDto,
  UpdateIngredientDto,
  UpdateRecipeDto,
  UpdateVersionDto,
} from './dto/recipe.dto';
import { RecipeBookRepository } from './recipe-book.repository';
import { RecipeCostingService } from './recipe-costing.service';
import type {
  IngredientOption,
  IngredientView,
  OpenVersionDetail,
  PendingApprovalView,
  Recipe,
  RecipeDetail,
  RecipeIngredient,
  RecipeListRow,
  RecipeVersion,
  VersionDetail,
} from './recipe-book.types';
import { RecipesRepository } from './recipes.repository';

/* BR-RCP-04 */
const MAX_LEVELS = 5;
const HIGH_SHRINKAGE_PCT = 50;

type Db = Knex | Knex.Transaction;

type Assignments = AuthorizationAssignment[];

/* Q2 - who is looking (for can_approve) */
export interface RecipeViewer {
  assignments: Assignments;
  userId: string;
}

const RECIPE_NAME_MAX = 150;

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === '23505'
  );
}

/*
 * RCP B-1a — recipes, versions and ingredients (FR-RCP-001 … 005, 013).
 * Writing happens on the draft version only; approval is B-1b.
 */
@Injectable()
export class RecipeBookService {
  constructor(
    private readonly repository: RecipeBookRepository,
    private readonly settingsRepository: RecipesRepository,
    private readonly uomConversionService: UomConversionService,
    private readonly costingService: RecipeCostingService,
    private readonly notifications: NotificationsService,
    private readonly locale: MenuLocaleService,
  ) {}

  /* ------------------------------ read ---------------------------- */

  list(query: ListRecipesQueryDto): Promise<RecipeListRow[]> {
    return this.repository.listRecipes({
      recipe_type: query.recipe_type,
      status: query.status,
      menu_item_id: query.menu_item_id,
      branch_id: query.branch_id,
      search: query.search?.trim() || undefined,
    });
  }

  async get(id: string, viewer?: RecipeViewer): Promise<RecipeDetail> {
    const row = await this.repository.findRecipeRow(id);

    if (!row) throw this.recipeNotFound();

    const versions = await this.repository.listVersions(
      this.repository.knex,
      id,
    );
    const current =
      versions.find((version) => version.id === row.current_version_id) ?? null;
    const open =
      versions.find(
        (version) =>
          version.status === 'draft' || version.status === 'pending_approval',
      ) ?? null;
    const details = await this.versionDetails(
      row,
      [current, open].filter(
        (version): version is NonNullable<typeof version> => version !== null,
      ),
    );

    const openDetail = open ? details.get(open.id) : undefined;

    return {
      ...row,
      current_version: current ? (details.get(current.id) ?? null) : null,
      open_version: openDetail
        ? await this.withCanApprove(openDetail, row.branch_id, viewer)
        : null,
    };
  }

  /*
   * Q2 - same rule as pending-approvals: the version waits for approval,
   * the viewer holds an approver role and is not the submitter.
   */
  private async withCanApprove(
    version: VersionDetail,
    branchId: string | null,
    viewer: RecipeViewer | undefined,
  ): Promise<OpenVersionDetail> {
    if (!viewer || version.status !== 'pending_approval') {
      return { ...version, can_approve: false };
    }

    const settings = await this.settingsRepository.getSettings();

    return {
      ...version,
      can_approve:
        version.submitted_by !== viewer.userId &&
        this.isApprover(
          viewer.assignments,
          settings.approver_role_codes,
          branchId,
        ),
    };
  }

  /*
   * Q2 - names per menu language (same rules as the menu): `name` is the
   * first language, `names` { lang: text | null }.
   */
  private async mergeNames(
    db: Db,
    current: Recipe | null,
    name: string | undefined,
    names: Record<string, string | null> | undefined,
  ): Promise<{ map: Record<string, string>; primary: string } | undefined> {
    const settings = await this.locale.settings(db);
    const merged = this.locale.mergeTranslations(
      settings,
      current?.names ?? {},
      name,
      names,
      { field: 'names', required: true, maxLength: RECIPE_NAME_MAX },
    );

    if (!merged) return undefined;

    if (!merged.primary) {
      throw new UnprocessableEntityException({
        code: 'PRIMARY_NAME_REQUIRED',
        message: `names is required in the first menu language (${settings.primary_language}).`,
        field: 'names',
        language: settings.primary_language,
      });
    }

    return { map: merged.map, primary: merged.primary };
  }

  async versions(
    id: string,
  ): Promise<(RecipeVersion & { yield_uom_code: string })[]> {
    await this.loadRecipe(this.repository.knex, id);

    return this.repository.listVersions(this.repository.knex, id);
  }

  async version(id: string, versionId: string): Promise<VersionDetail> {
    const recipe = await this.loadRecipe(this.repository.knex, id);
    const version = await this.repository.findVersion(
      this.repository.knex,
      id,
      versionId,
    );

    if (!version) throw this.versionNotFound();

    return (await this.versionDetails(recipe, [version])).get(
      version.id,
    ) as VersionDetail;
  }

  ingredientOptions(search: string | undefined): Promise<IngredientOption[]> {
    return this.repository.ingredientOptions(search?.trim() || undefined);
  }

  /* ------------------------------ recipes ------------------------- */

  async create(
    dto: CreateRecipeDto,
    actorUserId: string,
    assignments?: Assignments,
  ): Promise<RecipeDetail> {
    const id = await this.repository.knex.transaction(async (trx) => {
      const target = await this.resolveTarget(trx, dto);
      const recipeNames = await this.mergeNames(trx, null, dto.name, dto.names);

      if (!recipeNames) {
        throw new UnprocessableEntityException({
          code: 'PRIMARY_NAME_REQUIRED',
          message: 'name or names is required.',
          field: 'names',
        });
      }

      await this.assertYieldUnit(trx, target.output_item_id, dto.yield_uom_id);
      this.assertYieldIo(
        dto.total_input_qty ?? null,
        dto.total_output_qty ?? null,
      );
      await this.assertPortion(
        trx,
        dto.portion_size ?? null,
        dto.portion_uom_id ?? null,
      );

      let recipeId: string;

      try {
        recipeId = await this.repository.insertRecipe(trx, {
          recipe_type: dto.recipe_type,
          name: recipeNames.primary,
          names: JSON.stringify(recipeNames.map),
          menu_item_id: target.menu_item_id,
          output_item_id: target.output_item_id,
          branch_id: null,
          status: 'draft',
          created_by: actorUserId,
        });
      } catch (error) {
        if (isUniqueViolation(error)) throw this.duplicateRecipe();
        throw error;
      }

      const versionId = await this.repository.insertVersion(trx, {
        recipe_id: recipeId,
        version_no: 1,
        status: 'draft',
        yield_qty: new Decimal(dto.yield_qty).toFixed(4),
        yield_uom_id: dto.yield_uom_id,
        expected_yield_pct: dto.expected_yield_pct ?? null,
        total_input_qty: dto.total_input_qty ?? null,
        total_output_qty: dto.total_output_qty ?? null,
        portion_size: dto.portion_size ?? null,
        portion_uom_id: dto.portion_uom_id ?? null,
        portion_tolerance_pct: dto.portion_tolerance_pct ?? 5,
        notes: dto.notes?.trim() || null,
        created_by: actorUserId,
      });

      const recipe = (await this.repository.findRecipe(
        trx,
        recipeId,
      )) as Recipe;
      const ingredients = dto.ingredients ?? [];
      const seen = new Set<string>();

      for (const line of ingredients) {
        if (seen.has(line.inventory_item_id)) {
          throw this.duplicateIngredient(line.inventory_item_id);
        }

        seen.add(line.inventory_item_id);
      }

      await this.repository.insertIngredients(
        trx,
        await this.ingredientRows(trx, versionId, ingredients),
      );
      await this.assertGraph(
        trx,
        recipe,
        ingredients.map((item) => item.inventory_item_id),
      );

      return recipeId;
    });

    return this.get(
      id,
      assignments ? { assignments, userId: actorUserId } : undefined,
    );
  }

  async rename(
    id: string,
    dto: UpdateRecipeDto,
    assignments: Assignments,
    actorUserId: string,
  ): Promise<RecipeDetail> {
    await this.repository.knex.transaction(async (trx) => {
      const recipe = await this.loadWritable(trx, id, assignments);
      const recipeNames = await this.mergeNames(
        trx,
        recipe,
        dto.name,
        dto.names,
      );

      if (!recipeNames) throw this.nothingToUpdate();

      await this.repository.updateRecipe(trx, id, {
        name: recipeNames.primary,
        names: JSON.stringify(recipeNames.map),
        updated_by: actorUserId,
      });
    });

    return this.get(id, { assignments, userId: actorUserId });
  }

  /*
   * BR-RCP-12: recipes are archived, never deleted. A prep recipe
   * still used by other recipes cannot be archived (FR-RCP-004).
   */
  async archive(
    id: string,
    assignments: Assignments,
    actorUserId: string,
  ): Promise<RecipeDetail> {
    await this.repository.knex.transaction(async (trx) => {
      const recipe = await this.loadWritable(trx, id, assignments);

      if (recipe.output_item_id) {
        const users = await this.repository.recipesUsingItem(
          trx,
          recipe.output_item_id,
          recipe.id,
        );

        if (users.length > 0) {
          throw new ConflictException({
            code: 'RECIPE_IN_USE',
            message:
              'Other recipes use this prep product; remove it from them first.',
            used_by: users,
          });
        }
      }

      await this.repository.updateRecipe(trx, id, {
        status: 'archived',
        archived_at: new Date(),
        updated_by: actorUserId,
      });
    });

    return this.get(id, { assignments, userId: actorUserId });
  }

  /*
   * 3.2 — the branch goes back to the head-office recipe: its copy is
   * archived (kept as history) and the head-office recipe applies again.
   */
  async revertToHeadOffice(
    id: string,
    assignments: Assignments,
    actorUserId: string,
  ): Promise<RecipeDetail> {
    const sourceId = await this.repository.knex.transaction(async (trx) => {
      const recipe = await this.loadWritable(trx, id, assignments);

      if (!recipe.branch_id || !recipe.source_recipe_id) {
        throw new UnprocessableEntityException({
          code: 'NOT_BRANCH_COPY',
          message: 'Only a branch copy can go back to the head-office recipe.',
        });
      }

      const open = await this.repository.findOpenVersion(trx, id);

      if (open) {
        await this.notifications.resolve(
          trx,
          { kind: 'recipe_version', id: open.id },
          ['recipe.approval_pending'],
        );
      }

      await this.repository.updateRecipe(trx, id, {
        status: 'archived',
        archived_at: new Date(),
        updated_by: actorUserId,
      });

      return recipe.source_recipe_id;
    });

    return this.get(sourceId, { assignments, userId: actorUserId });
  }

  /* ------------------------------ versions ------------------------ */

  /*
   * FR-RCP-005 — a change starts as a new draft copied from the
   * current approved version.
   */
  async newVersion(
    id: string,
    assignments: Assignments,
    actorUserId: string,
  ): Promise<VersionDetail> {
    const versionId = await this.repository.knex.transaction(async (trx) => {
      const recipe = await this.loadWritable(trx, id, assignments);
      const open = await this.repository.findOpenVersion(trx, id);

      if (open) {
        throw new ConflictException({
          code: 'OPEN_VERSION_EXISTS',
          message:
            'The recipe already has a draft or a version waiting for approval.',
          version_id: open.id,
          status: open.status,
        });
      }

      const current = recipe.current_version_id
        ? await this.repository.findVersion(trx, id, recipe.current_version_id)
        : undefined;

      if (!current) {
        throw new UnprocessableEntityException({
          code: 'NO_APPROVED_VERSION',
          message: 'The recipe has no approved version to copy yet.',
        });
      }

      const newId = await this.repository.insertVersion(trx, {
        recipe_id: id,
        version_no: await this.repository.nextVersionNo(trx, id),
        status: 'draft',
        yield_qty: current.yield_qty,
        yield_uom_id: current.yield_uom_id,
        expected_yield_pct: current.expected_yield_pct,
        total_input_qty: current.total_input_qty,
        total_output_qty: current.total_output_qty,
        portion_size: current.portion_size,
        portion_uom_id: current.portion_uom_id,
        portion_tolerance_pct: current.portion_tolerance_pct,
        notes: current.notes,
        created_by: actorUserId,
      });

      await this.repository.copyIngredients(trx, current.id, newId);
      await this.repository.copySpecCard(trx, current.id, newId);

      return newId;
    });

    return this.version(id, versionId);
  }

  async updateVersion(
    id: string,
    versionId: string,
    dto: UpdateVersionDto,
    assignments: Assignments,
    actorUserId: string,
  ): Promise<VersionDetail> {
    await this.repository.knex.transaction(async (trx) => {
      const recipe = await this.loadWritable(trx, id, assignments);
      const version = await this.loadDraft(trx, id, versionId);
      const data: Record<string, unknown> = {};

      if (dto.yield_qty !== undefined)
        data.yield_qty = new Decimal(dto.yield_qty).toFixed(4);
      if (dto.yield_uom_id !== undefined) {
        await this.assertYieldUnit(
          trx,
          recipe.output_item_id,
          dto.yield_uom_id,
        );
        data.yield_uom_id = dto.yield_uom_id;
      }
      if (dto.expected_yield_pct !== undefined)
        data.expected_yield_pct = dto.expected_yield_pct;
      if (dto.total_input_qty !== undefined)
        data.total_input_qty = dto.total_input_qty;
      if (dto.total_output_qty !== undefined)
        data.total_output_qty = dto.total_output_qty;
      if (dto.notes !== undefined) data.notes = dto.notes?.trim() || null;
      if (dto.portion_size !== undefined) data.portion_size = dto.portion_size;
      if (dto.portion_uom_id !== undefined) {
        data.portion_uom_id = dto.portion_uom_id;
      }
      if (dto.portion_tolerance_pct !== undefined) {
        data.portion_tolerance_pct = dto.portion_tolerance_pct;
      }

      if (Object.keys(data).length === 0) throw this.nothingToUpdate();

      await this.assertPortion(
        trx,
        dto.portion_size !== undefined
          ? dto.portion_size
          : version.portion_size,
        dto.portion_uom_id !== undefined
          ? dto.portion_uom_id
          : version.portion_uom_id,
      );

      this.assertYieldIo(
        dto.total_input_qty !== undefined
          ? dto.total_input_qty
          : version.total_input_qty,
        dto.total_output_qty !== undefined
          ? dto.total_output_qty
          : version.total_output_qty,
      );

      await this.repository.updateVersion(trx, versionId, {
        ...data,
        updated_by: actorUserId,
      });
    });

    return this.version(id, versionId);
  }

  /*
   * A draft can be dropped, except the first version of a recipe that
   * was never approved (archive the recipe instead).
   */
  async deleteVersion(
    id: string,
    versionId: string,
    assignments: Assignments,
    actorUserId?: string,
  ): Promise<RecipeDetail> {
    await this.repository.knex.transaction(async (trx) => {
      await this.loadWritable(trx, id, assignments);
      await this.loadDraft(trx, id, versionId);

      if ((await this.repository.countVersions(trx, id)) === 1) {
        throw new ConflictException({
          code: 'ONLY_VERSION',
          message:
            'This is the only version of the recipe; archive the recipe instead.',
        });
      }

      await this.repository.deleteVersion(trx, versionId);
    });

    return this.get(
      id,
      actorUserId ? { assignments, userId: actorUserId } : undefined,
    );
  }

  /* ------------------------------ ingredients --------------------- */

  async addIngredient(
    id: string,
    versionId: string,
    dto: IngredientDto,
    assignments: Assignments,
  ): Promise<VersionDetail> {
    await this.repository.knex.transaction(async (trx) => {
      const recipe = await this.loadWritable(trx, id, assignments);

      await this.loadDraft(trx, id, versionId);

      /* E1: one line per ingredient in a version (edit the quantity instead) */
      if (
        (await this.repository.ingredientItemIds(trx, versionId)).includes(
          dto.inventory_item_id,
        )
      ) {
        throw this.duplicateIngredient(dto.inventory_item_id);
      }

      await this.repository.insertIngredients(
        trx,
        await this.ingredientRows(trx, versionId, [dto]),
      );
      await this.assertGraph(
        trx,
        recipe,
        await this.repository.ingredientItemIds(trx, versionId),
      );
    });

    return this.version(id, versionId);
  }

  async updateIngredient(
    id: string,
    versionId: string,
    ingredientId: string,
    dto: UpdateIngredientDto,
    assignments: Assignments,
  ): Promise<VersionDetail> {
    await this.repository.knex.transaction(async (trx) => {
      await this.loadWritable(trx, id, assignments);
      await this.loadDraft(trx, id, versionId);

      const line = await this.repository.findIngredient(
        trx,
        versionId,
        ingredientId,
      );

      if (!line) throw this.ingredientNotFound();

      const data: Record<string, unknown> = {};

      if (dto.is_optional !== undefined) data.is_optional = dto.is_optional;
      if (dto.sort_order !== undefined) data.sort_order = dto.sort_order;
      if (dto.notes !== undefined) data.notes = dto.notes?.trim() || null;

      if (
        dto.net_qty !== undefined ||
        dto.uom_id !== undefined ||
        dto.shrinkage_pct !== undefined
      ) {
        const [row] = await this.ingredientRows(trx, versionId, [
          {
            inventory_item_id: line.inventory_item_id,
            net_qty: dto.net_qty ?? Number(line.net_qty),
            uom_id: dto.uom_id ?? line.uom_id,
            shrinkage_pct: dto.shrinkage_pct ?? Number(line.shrinkage_pct),
          },
        ]);

        data.net_qty = row?.net_qty;
        data.uom_id = row?.uom_id;
        data.shrinkage_pct = row?.shrinkage_pct;
        data.base_qty = row?.base_qty;
      }

      if (Object.keys(data).length === 0) throw this.nothingToUpdate();

      await this.repository.updateIngredient(trx, ingredientId, data);
    });

    return this.version(id, versionId);
  }

  async removeIngredient(
    id: string,
    versionId: string,
    ingredientId: string,
    assignments: Assignments,
  ): Promise<VersionDetail> {
    await this.repository.knex.transaction(async (trx) => {
      await this.loadWritable(trx, id, assignments);
      await this.loadDraft(trx, id, versionId);

      if (!(await this.repository.findIngredient(trx, versionId, ingredientId)))
        throw this.ingredientNotFound();

      await this.repository.deleteIngredient(trx, ingredientId);
    });

    return this.version(id, versionId);
  }

  /* ------------------------------ approval ------------------------ */

  /*
   * FR-RCP-007 — draft -> pending_approval. Checked here and again on
   * approval: ingredients, prep yield data (FR-RCP-002), sub-recipes.
   */
  async submit(
    id: string,
    versionId: string,
    assignments: Assignments,
    actorUserId: string,
  ): Promise<VersionDetail> {
    await this.repository.knex.transaction(async (trx) => {
      const recipe = await this.loadWritable(trx, id, assignments);
      const version = await this.loadDraft(trx, id, versionId);

      await this.assertReady(trx, recipe, version);
      await this.repository.updateVersion(trx, versionId, {
        status: 'pending_approval',
        submitted_by: actorUserId,
        submitted_at: new Date(),
        rejection_reason: null,
        updated_by: actorUserId,
      });

      const settings = await this.settingsRepository.getSettings();

      await this.notifications.notify(trx, {
        type: 'recipe.approval_pending',
        params: {
          recipe_name: recipe.name,
          recipe_names: recipe.names,
          version_no: version.version_no,
          recipe_type: recipe.recipe_type,
          is_branch_copy: recipe.branch_id !== null,
        },
        entity: { kind: 'recipe_version', id: versionId, label: recipe.name },
        branchId: recipe.branch_id,
        actorUserId,
        recipients: {
          userIds: await this.repository.approverUserIds(
            trx,
            settings.approver_role_codes,
          ),
        },
        excludeUserIds: [actorUserId],
        dedupeKey: `recipe.approval_pending:${versionId}:${new Date().toISOString()}`,
      });
    });

    return this.version(id, versionId);
  }

  /*
   * Back to draft by a writer (e.g. to fix something before review).
   */
  async withdraw(
    id: string,
    versionId: string,
    assignments: Assignments,
    actorUserId: string,
  ): Promise<VersionDetail> {
    await this.repository.knex.transaction(async (trx) => {
      await this.loadWritable(trx, id, assignments);
      await this.loadPending(trx, id, versionId);
      await this.repository.updateVersion(trx, versionId, {
        status: 'draft',
        submitted_by: null,
        submitted_at: null,
        updated_by: actorUserId,
      });
      await this.notifications.resolve(
        trx,
        { kind: 'recipe_version', id: versionId },
        ['recipe.approval_pending'],
      );
    });

    return this.version(id, versionId);
  }

  /*
   * Approver = a role picked in the kitchen settings (restaurant wide,
   * or on the recipe branch for a branch copy), never the submitter
   * (BR-RCP-08). The approved version becomes current; the previous one
   * is superseded (FR-RCP-005).
   */
  async approve(
    id: string,
    versionId: string,
    assignments: Assignments,
    actorUserId: string,
  ): Promise<RecipeDetail> {
    await this.repository.knex.transaction(async (trx) => {
      const recipe = await this.loadOpenRecipe(trx, id);
      const version = await this.loadPending(trx, id, versionId);

      await this.assertApprover(assignments, recipe, version, actorUserId);
      await this.assertReady(trx, recipe, version);
      await assertTrainingGateForVersion(trx, versionId);

      if (recipe.current_version_id) {
        await this.repository.updateVersion(trx, recipe.current_version_id, {
          status: 'superseded',
        });
      }

      await this.repository.updateVersion(trx, versionId, {
        status: 'approved',
        approved_by: actorUserId,
        approved_at: new Date(),
      });
      await this.repository.updateRecipe(trx, id, {
        current_version_id: versionId,
        status: 'active',
        updated_by: actorUserId,
      });

      /* FR-RCP-008: keep the cost at approval time */
      await this.costingService.snapshot(
        trx,
        { ...recipe, current_version_id: versionId, status: 'active' },
        versionId,
        'approval',
        actorUserId,
      );

      await this.notifications.resolve(
        trx,
        { kind: 'recipe_version', id: versionId },
        ['recipe.approval_pending'],
      );
      await this.notifications.notify(trx, {
        type: 'recipe.approved',
        params: {
          recipe_name: recipe.name,
          recipe_names: recipe.names,
          version_no: version.version_no,
        },
        entity: { kind: 'recipe_version', id: versionId, label: recipe.name },
        branchId: recipe.branch_id,
        actorUserId,
        recipients: { userIds: [version.submitted_by] },
        dedupeKey: `recipe.approved:${versionId}`,
      });
    });

    return this.get(id, { assignments, userId: actorUserId });
  }

  async reject(
    id: string,
    versionId: string,
    reason: string,
    assignments: Assignments,
    actorUserId: string,
  ): Promise<VersionDetail> {
    await this.repository.knex.transaction(async (trx) => {
      const recipe = await this.loadOpenRecipe(trx, id);
      const version = await this.loadPending(trx, id, versionId);

      await this.assertApprover(assignments, recipe, version, actorUserId);
      await this.repository.updateVersion(trx, versionId, {
        status: 'draft',
        rejection_reason: reason.trim(),
        updated_by: actorUserId,
      });
      await this.notifications.resolve(
        trx,
        { kind: 'recipe_version', id: versionId },
        ['recipe.approval_pending'],
      );
      await this.notifications.notify(trx, {
        type: 'recipe.rejected',
        params: {
          recipe_name: recipe.name,
          recipe_names: recipe.names,
          version_no: version.version_no,
          reason: reason.trim(),
        },
        entity: { kind: 'recipe_version', id: versionId, label: recipe.name },
        branchId: recipe.branch_id,
        actorUserId,
        recipients: { userIds: [version.submitted_by] },
        dedupeKey: `recipe.rejected:${versionId}:${new Date().toISOString()}`,
      });
    });

    return this.version(id, versionId);
  }

  async pendingApprovals(
    assignments: Assignments,
    actorUserId: string,
  ): Promise<PendingApprovalView[]> {
    const settings = await this.settingsRepository.getSettings();
    const rows = await this.repository.listPending();

    return rows.map((row) => ({
      ...row,
      can_approve:
        row.submitted_by !== actorUserId &&
        this.isApprover(
          assignments,
          settings.approver_role_codes,
          row.branch_id,
        ),
    }));
  }

  /* ------------------------------ branch copies ------------------- */

  /*
   * Decision 2026-10-11: a branch can change a head-office recipe for
   * itself — the copy starts as v1 draft from the current approved
   * version and goes through the same approval.
   */
  async branchCopy(
    id: string,
    dto: BranchCopyDto,
    assignments: Assignments,
    actorUserId: string,
  ): Promise<RecipeDetail> {
    const copyId = await this.repository.knex.transaction(async (trx) => {
      const source = await this.loadOpenRecipe(trx, id);

      if (source.branch_id) {
        throw new UnprocessableEntityException({
          code: 'NOT_HEAD_OFFICE_RECIPE',
          message: 'Copy the head-office recipe, not a branch copy.',
        });
      }

      const branch = await this.repository.findBranch(trx, dto.branch_id);

      if (!branch)
        throw new NotFoundException({
          code: 'BRANCH_NOT_FOUND',
          message: 'Branch was not found.',
        });

      if (
        !hasPermissionForBranch(assignments, 'rcp.recipe.update', branch.id)
      ) {
        throw new ForbiddenException({
          code: 'RECIPE_SCOPE_DENIED',
          message: 'You cannot change recipes of this branch.',
        });
      }

      const current = source.current_version_id
        ? await this.repository.findVersion(trx, id, source.current_version_id)
        : undefined;

      if (!current) {
        throw new UnprocessableEntityException({
          code: 'NO_APPROVED_VERSION',
          message: 'The recipe has no approved version to copy yet.',
        });
      }

      const column = source.menu_item_id ? 'menu_item_id' : 'output_item_id';
      const target = (source.menu_item_id ?? source.output_item_id) as string;

      if (
        await this.repository.findActiveRecipeFor(
          trx,
          column,
          target,
          branch.id,
        )
      )
        throw this.duplicateRecipe();

      let recipeId: string;

      try {
        recipeId = await this.repository.insertRecipe(trx, {
          recipe_type: source.recipe_type,
          name: source.name,
          names: JSON.stringify(source.names),
          menu_item_id: source.menu_item_id,
          output_item_id: source.output_item_id,
          branch_id: branch.id,
          source_recipe_id: source.id,
          source_version_id: current.id,
          status: 'draft',
          created_by: actorUserId,
        });
      } catch (error) {
        if (isUniqueViolation(error)) throw this.duplicateRecipe();
        throw error;
      }

      const versionId = await this.repository.insertVersion(trx, {
        recipe_id: recipeId,
        version_no: 1,
        status: 'draft',
        yield_qty: current.yield_qty,
        yield_uom_id: current.yield_uom_id,
        expected_yield_pct: current.expected_yield_pct,
        total_input_qty: current.total_input_qty,
        total_output_qty: current.total_output_qty,
        portion_size: current.portion_size,
        portion_uom_id: current.portion_uom_id,
        portion_tolerance_pct: current.portion_tolerance_pct,
        notes: current.notes,
        created_by: actorUserId,
      });

      await this.repository.copyIngredients(trx, current.id, versionId);
      await this.repository.copySpecCard(trx, current.id, versionId);

      return recipeId;
    });

    return this.get(copyId, { assignments, userId: actorUserId });
  }

  /* ------------------------------ helpers ------------------------- */

  /*
   * Decision 2026-10-20: recipes are owned by the head office. A branch
   * copy is a request from the branch; only approver roles held at
   * restaurant level (tenant) approve or reject it — never a branch role.
   * branchId is kept for the call sites.
   */
  private isApprover(
    assignments: Assignments,
    roles: string[],
    branchId: string | null,
  ): boolean {
    void branchId;

    return assignments.some(
      (assignment) =>
        roles.includes(assignment.role_code) &&
        assignment.scope_type === 'tenant',
    );
  }

  private async assertApprover(
    assignments: Assignments,
    recipe: Recipe,
    version: RecipeVersion,
    actorUserId: string,
  ): Promise<void> {
    const settings = await this.settingsRepository.getSettings();

    if (
      !this.isApprover(
        assignments,
        settings.approver_role_codes,
        recipe.branch_id,
      )
    ) {
      throw new ForbiddenException({
        code: 'NOT_RECIPE_APPROVER',
        message:
          'Your role is not allowed to approve recipes (kitchen settings).',
        approver_roles: settings.approver_role_codes,
      });
    }

    if (version.submitted_by === actorUserId) {
      throw new ForbiddenException({
        code: 'SELF_APPROVAL_FORBIDDEN',
        message: 'You cannot approve or reject your own request.',
      });
    }
  }

  /*
   * BR-RCP-03 (at least one ingredient), FR-RCP-002 (prep yield data),
   * FR-RCP-004 (sub-recipes active, no loops, 5 levels).
   */
  private async assertReady(
    db: Db,
    recipe: Recipe,
    version: RecipeVersion,
  ): Promise<void> {
    if ((await this.repository.countIngredients(db, version.id)) === 0) {
      throw new UnprocessableEntityException({
        code: 'RECIPE_EMPTY',
        message: 'Add at least one ingredient first.',
      });
    }

    if (
      recipe.recipe_type === 'prep' &&
      (version.total_input_qty === null || version.total_output_qty === null)
    ) {
      throw new UnprocessableEntityException({
        code: 'YIELD_DATA_REQUIRED',
        message:
          'A prep recipe needs total_input_qty and total_output_qty before approval.',
      });
    }

    await this.assertGraph(
      db,
      recipe,
      await this.repository.ingredientItemIds(db, version.id),
    );
  }

  private async loadOpenRecipe(
    trx: Knex.Transaction,
    id: string,
  ): Promise<Recipe> {
    const recipe = await this.loadRecipe(trx, id);

    if (recipe.status === 'archived') {
      throw new ConflictException({
        code: 'RECIPE_ARCHIVED',
        message: 'The recipe is archived.',
      });
    }

    return recipe;
  }

  private async loadPending(
    trx: Knex.Transaction,
    recipeId: string,
    versionId: string,
  ): Promise<RecipeVersion> {
    const version = await this.repository.findVersion(trx, recipeId, versionId);

    if (!version) throw this.versionNotFound();

    if (version.status !== 'pending_approval') {
      throw new ConflictException({
        code: 'VERSION_NOT_PENDING',
        message: 'The version is not waiting for approval.',
        status: version.status,
      });
    }

    return version;
  }

  private async resolveTarget(
    db: Db,
    dto: CreateRecipeDto,
  ): Promise<{ menu_item_id: string | null; output_item_id: string | null }> {
    if (dto.recipe_type === 'menu') {
      if (!dto.menu_item_id || dto.output_item_id) {
        throw new UnprocessableEntityException({
          code: 'MENU_ITEM_REQUIRED',
          message: 'A menu recipe needs menu_item_id (and no output_item_id).',
        });
      }

      const item = await this.repository.findMenuItem(db, dto.menu_item_id);

      if (!item || item.status === 'archived') {
        throw new UnprocessableEntityException({
          code: 'ITEM_NOT_FOUND_OR_INACTIVE',
          message: 'The menu item was not found or is archived.',
        });
      }

      if (
        await this.repository.findActiveRecipeFor(
          db,
          'menu_item_id',
          item.id,
          null,
        )
      )
        throw this.duplicateRecipe();

      return { menu_item_id: item.id, output_item_id: null };
    }

    if (!dto.output_item_id || dto.menu_item_id) {
      throw new UnprocessableEntityException({
        code: 'OUTPUT_ITEM_REQUIRED',
        message:
          'A prep recipe needs output_item_id (the inventory item it produces).',
      });
    }

    const [output] = await this.repository.findInventoryItems(db, [
      dto.output_item_id,
    ]);

    if (!output || output.status !== 'active') {
      throw new UnprocessableEntityException({
        code: 'OUTPUT_ITEM_NOT_FOUND',
        message: 'The output inventory item was not found or is archived.',
      });
    }

    if (
      await this.repository.findActiveRecipeFor(
        db,
        'output_item_id',
        output.id,
        null,
      )
    )
      throw this.duplicateRecipe();

    return { menu_item_id: null, output_item_id: output.id };
  }

  /*
   * A prep batch is counted in its output item: the yield unit must
   * convert to the item base unit.
   */
  private async assertYieldUnit(
    db: Db,
    outputItemId: string | null,
    yieldUomId: string,
  ): Promise<void> {
    if (!(await this.repository.findUnit(db, yieldUomId))) {
      throw new UnprocessableEntityException({
        code: 'UNIT_NOT_FOUND',
        message: 'The yield unit was not found.',
      });
    }

    if (!outputItemId) return;

    const [output] = await this.repository.findInventoryItems(db, [
      outputItemId,
    ]);

    if (output && output.base_uom_id !== yieldUomId) {
      await this.uomConversionService.convert({
        item_id: outputItemId,
        from_unit_id: yieldUomId,
        to_unit_id: output.base_uom_id,
        qty: 1,
      });
    }
  }

  /*
   * FR-RCP-011 — size and unit together; tolerance 0–50 (DTO).
   */
  private async assertPortion(
    db: Db,
    size: number | string | null,
    uomId: string | null,
  ): Promise<void> {
    if ((size === null) !== (uomId === null)) {
      throw new UnprocessableEntityException({
        code: 'PORTION_INCOMPLETE',
        message: 'Send both portion_size and portion_uom_id, or neither.',
      });
    }

    if (uomId && !(await this.repository.findUnit(db, uomId))) {
      throw new UnprocessableEntityException({
        code: 'UNIT_NOT_FOUND',
        message: 'The portion unit was not found.',
      });
    }
  }

  private assertYieldIo(
    input: number | string | null,
    output: number | string | null,
  ): void {
    if ((input === null) !== (output === null)) {
      throw new UnprocessableEntityException({
        code: 'YIELD_IO_INCOMPLETE',
        message: 'Send both total_input_qty and total_output_qty, or neither.',
      });
    }
  }

  /*
   * FR-RCP-003: gross = net / (1 − shrinkage%); base_qty = gross in
   * the item base unit (what the stock loses).
   */
  /*
   * Also used for the modifier option ingredients.
   */
  async ingredientRows(
    db: Db,
    versionId: string,
    items: IngredientDto[],
  ): Promise<Record<string, unknown>[]> {
    const found = await this.repository.findInventoryItems(db, [
      ...new Set(items.map((item) => item.inventory_item_id)),
    ]);
    const rows: Record<string, unknown>[] = [];

    for (const [index, item] of items.entries()) {
      const stock = found.find((row) => row.id === item.inventory_item_id);

      if (!stock || stock.status !== 'active') {
        throw new UnprocessableEntityException({
          code: 'INGREDIENT_NOT_FOUND',
          message:
            'An ingredient was not found or is archived in the inventory.',
          inventory_item_id: item.inventory_item_id,
        });
      }

      if (!(await this.repository.findUnit(db, item.uom_id))) {
        throw new UnprocessableEntityException({
          code: 'UNIT_NOT_FOUND',
          message: 'The ingredient unit was not found.',
        });
      }

      const shrinkage = new Decimal(item.shrinkage_pct ?? 0);
      const gross = new Decimal(item.net_qty).div(
        new Decimal(1).minus(shrinkage.div(100)),
      );
      const base =
        item.uom_id === stock.base_uom_id
          ? gross
          : new Decimal(
              (
                await this.uomConversionService.convert({
                  item_id: stock.id,
                  from_unit_id: item.uom_id,
                  to_unit_id: stock.base_uom_id,
                  qty: gross.toNumber(),
                })
              ).qty_converted,
            );

      rows.push({
        version_id: versionId,
        inventory_item_id: stock.id,
        net_qty: new Decimal(item.net_qty).toFixed(6),
        uom_id: item.uom_id,
        shrinkage_pct: shrinkage.toFixed(2),
        base_qty: base.toDecimalPlaces(6, Decimal.ROUND_HALF_UP).toFixed(6),
        is_optional: item.is_optional ?? false,
        sort_order: item.sort_order ?? index,
        notes: item.notes?.trim() || null,
      });
    }

    return rows;
  }

  /*
   * FR-RCP-004 / BR-RCP-04 — sub-recipes: an ingredient that is the
   * product of a prep recipe links the two recipes. The prep recipe must
   * be active, the links must not loop, and the longest chain is 5.
   * Returns the levels of this recipe.
   */
  private async assertGraph(
    db: Db,
    recipe: Recipe,
    proposedItemIds: string[],
  ): Promise<number> {
    const graph = await this.buildGraph(db);

    for (const itemId of new Set(proposedItemIds)) {
      const producer = graph.producer.get(itemId);

      if (
        producer &&
        producer !== recipe.id &&
        graph.status.get(producer) !== 'active'
      ) {
        throw new UnprocessableEntityException({
          code: 'SUB_RECIPE_NOT_ACTIVE',
          message: 'The prep recipe of this ingredient is not approved yet.',
          inventory_item_id: itemId,
          prep_recipe_id: producer,
        });
      }
    }

    graph.uses.set(recipe.id, new Set(proposedItemIds));
    graph.names.set(recipe.id, recipe.name);
    if (recipe.output_item_id && !recipe.branch_id)
      graph.producer.set(recipe.output_item_id, recipe.id);

    const memo = new Map<string, number>();
    const stack: string[] = [];

    const visit = (id: string): number => {
      const at = stack.indexOf(id);

      if (at >= 0) {
        throw new UnprocessableEntityException({
          code: 'CIRCULAR_RECIPE_REFERENCE',
          message: 'The recipes use each other in a loop.',
          path: [...stack.slice(at), id].map(
            (recipeId) => graph.names.get(recipeId) ?? recipeId,
          ),
        });
      }

      const known = memo.get(id);

      if (known !== undefined) return known;

      stack.push(id);

      let deepest = 0;

      for (const itemId of graph.uses.get(id) ?? []) {
        const child = graph.producer.get(itemId);

        if (child) deepest = Math.max(deepest, visit(child));
      }

      stack.pop();
      memo.set(id, deepest + 1);

      return deepest + 1;
    };

    let longest = 0;

    for (const id of graph.uses.keys()) longest = Math.max(longest, visit(id));

    if (longest > MAX_LEVELS) {
      throw new UnprocessableEntityException({
        code: 'MAX_SUB_RECIPE_DEPTH_EXCEEDED',
        message: `Recipes can be nested ${MAX_LEVELS} levels at most.`,
        max_levels: MAX_LEVELS,
        levels: longest,
      });
    }

    return memo.get(recipe.id) ?? 1;
  }

  private async buildGraph(db: Db): Promise<{
    uses: Map<string, Set<string>>;
    producer: Map<string, string>;
    names: Map<string, string>;
    status: Map<string, string>;
  }> {
    const edges = await this.repository.recipeEdges(db);
    const uses = new Map<string, Set<string>>();
    const producer = new Map<string, string>();
    const names = new Map<string, string>();
    const status = new Map<string, string>();

    for (const edge of edges) {
      const set = uses.get(edge.recipe_id) ?? new Set<string>();

      if (edge.inventory_item_id) set.add(edge.inventory_item_id);
      uses.set(edge.recipe_id, set);
      names.set(edge.recipe_id, edge.recipe_name);
      status.set(edge.recipe_id, edge.status);

      /* only head-office prep recipes define a product */
      if (
        edge.recipe_type === 'prep' &&
        edge.output_item_id &&
        !edge.branch_id
      ) {
        producer.set(edge.output_item_id, edge.recipe_id);
      }
    }

    return { uses, producer, names, status };
  }

  /*
   * Levels without throwing (read side).
   */
  private levelsOf(
    graph: { uses: Map<string, Set<string>>; producer: Map<string, string> },
    itemIds: string[],
  ): number {
    const memo = new Map<string, number>();

    const visit = (id: string, path: Set<string>): number => {
      if (path.has(id)) return 0;

      const known = memo.get(id);

      if (known !== undefined) return known;

      path.add(id);

      let deepest = 0;

      for (const itemId of graph.uses.get(id) ?? []) {
        const child = graph.producer.get(itemId);

        if (child) deepest = Math.max(deepest, visit(child, path));
      }

      path.delete(id);
      memo.set(id, deepest + 1);

      return deepest + 1;
    };

    let deepest = 0;

    for (const itemId of itemIds) {
      const child = graph.producer.get(itemId);

      if (child) deepest = Math.max(deepest, visit(child, new Set()));
    }

    return deepest + 1;
  }

  private async versionDetails(
    recipe: Recipe,
    versions: (RecipeVersion & { yield_uom_code: string })[],
  ): Promise<Map<string, VersionDetail>> {
    const db = this.repository.knex;
    const ingredients = await this.repository.listIngredients(
      db,
      versions.map((version) => version.id),
    );
    const settings = await this.settingsRepository.getSettings();
    const graph = await this.buildGraph(db);
    const result = new Map<string, VersionDetail>();
    const portionUnits = await this.repository.uomCodes(
      db,
      versions
        .map((version) => version.portion_uom_id)
        .filter((unitId): unitId is string => unitId !== null),
    );

    for (const version of versions) {
      const own = ingredients.filter((line) => line.version_id === version.id);
      const views: IngredientView[] = own.map((line) => ({
        ...line,
        warnings: this.ingredientWarnings(line),
      }));

      const portion = version.portion_size
        ? new Decimal(version.portion_size)
        : null;
      const tolerance = portion
        ? portion.mul(version.portion_tolerance_pct).div(100)
        : null;

      result.set(version.id, {
        ...version,
        portion_uom_code: version.portion_uom_id
          ? (portionUnits.get(version.portion_uom_id) ?? null)
          : null,
        portion_min:
          portion && tolerance ? portion.minus(tolerance).toFixed(4) : null,
        portion_max:
          portion && tolerance ? portion.plus(tolerance).toFixed(4) : null,
        ingredients: views,
        warnings: this.versionWarnings(
          recipe,
          version,
          own,
          new Decimal(settings.yield_variance_warning_pts),
        ),
        levels: this.levelsOf(
          graph,
          own.map((line) => line.inventory_item_id),
        ),
      });
    }

    return result;
  }

  private ingredientWarnings(line: RecipeIngredient): string[] {
    const shrinkage = new Decimal(line.shrinkage_pct);
    const warnings: string[] = [];

    /* FR-RCP-003: guidance only */
    if (shrinkage.isZero()) warnings.push('SHRINKAGE_NOT_SET');
    if (shrinkage.greaterThan(HIGH_SHRINKAGE_PCT))
      warnings.push('HIGH_SHRINKAGE');

    return warnings;
  }

  private versionWarnings(
    recipe: Recipe,
    version: RecipeVersion,
    lines: RecipeIngredient[],
    variancePoints: Decimal,
  ): string[] {
    const warnings: string[] = [];

    if (lines.length === 0) warnings.push('NO_INGREDIENTS');

    const ids = lines.map((line) => line.inventory_item_id);

    /* FR-RCP-008: duplicate lines are summed; suggest merging */
    if (new Set(ids).size !== ids.length) warnings.push('DUPLICATE_INGREDIENT');

    if (version.actual_yield_pct !== null) {
      const actual = new Decimal(version.actual_yield_pct);

      /* FR-RCP-002 */
      if (actual.greaterThan(100)) warnings.push('OUTPUT_ABOVE_INPUT');

      if (
        version.expected_yield_pct !== null &&
        actual
          .minus(version.expected_yield_pct)
          .abs()
          .greaterThan(variancePoints)
      ) {
        warnings.push('YIELD_VARIANCE');
      }
    } else if (recipe.recipe_type === 'prep') {
      /* needed before approval (FR-RCP-002 YIELD_DATA_REQUIRED) */
      warnings.push('YIELD_DATA_MISSING');
    }

    return warnings;
  }

  private async loadRecipe(db: Db, id: string): Promise<Recipe> {
    const recipe = await this.repository.findRecipe(db, id);

    if (!recipe) throw this.recipeNotFound();

    return recipe;
  }

  /*
   * Head-office recipes need restaurant-wide rcp.recipe.update; a
   * branch copy needs it for that branch.
   */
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
        message: recipe.branch_id
          ? 'You cannot change recipes of this branch.'
          : 'Only restaurant-wide users can change head-office recipes.',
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

  private async loadDraft(
    trx: Knex.Transaction,
    recipeId: string,
    versionId: string,
  ): Promise<RecipeVersion> {
    const version = await this.repository.findVersion(trx, recipeId, versionId);

    if (!version) throw this.versionNotFound();

    if (version.status !== 'draft') {
      throw new ConflictException({
        code: 'VERSION_IMMUTABLE',
        message:
          'Only a draft version can be changed; open a new version instead.',
        status: version.status,
      });
    }

    return version;
  }

  private recipeNotFound(): NotFoundException {
    return new NotFoundException({
      code: 'RECIPE_NOT_FOUND',
      message: 'Recipe was not found.',
    });
  }

  private versionNotFound(): NotFoundException {
    return new NotFoundException({
      code: 'VERSION_NOT_FOUND',
      message: 'Recipe version was not found.',
    });
  }

  private duplicateIngredient(itemId: string): ConflictException {
    return new ConflictException({
      code: 'DUPLICATE_INGREDIENT',
      message:
        'This ingredient is already in the version. Change its quantity instead of adding it twice.',
      inventory_item_id: itemId,
    });
  }

  private ingredientNotFound(): NotFoundException {
    return new NotFoundException({
      code: 'INGREDIENT_LINE_NOT_FOUND',
      message: 'The ingredient line was not found.',
    });
  }

  private duplicateRecipe(): ConflictException {
    return new ConflictException({
      code: 'DUPLICATE_ACTIVE_RECIPE',
      message: 'This item already has a recipe; edit it with a new version.',
    });
  }

  private nothingToUpdate(): UnprocessableEntityException {
    return new UnprocessableEntityException({
      code: 'NOTHING_TO_UPDATE',
      message: 'At least one field is required.',
    });
  }
}
