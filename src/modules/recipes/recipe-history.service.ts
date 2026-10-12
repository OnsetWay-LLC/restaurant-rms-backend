import { Injectable, NotFoundException } from '@nestjs/common';

import { isBranchInScope } from '../../auth/authorization/data-scope';
import type { DataScope } from '../../auth/authorization/data-scope';

import {
  CompareVersionsQueryDto,
  RecipeHistoryQueryDto,
} from './dto/history.dto';
import { RecipeBookRepository } from './recipe-book.repository';
import type {
  Recipe,
  RecipeIngredient,
  RecipeVersion,
} from './recipe-book.types';
import { RecipeHistoryRepository } from './recipe-history.repository';
import type {
  FieldChange,
  IngredientSummary,
  RecipeHistory,
  VersionComparison,
} from './recipe-history.types';
import { RecipeSpecCardRepository } from './recipe-spec-card.repository';

const VERSION_FIELDS = [
  'yield_qty',
  'yield_uom_code',
  'expected_yield_pct',
  'total_input_qty',
  'total_output_qty',
  'portion_size',
  'portion_uom_id',
  'portion_tolerance_pct',
  'notes',
] as const;

const INGREDIENT_FIELDS = [
  'net_qty',
  'uom_code',
  'shrinkage_pct',
  'base_qty',
  'is_optional',
  'notes',
] as const;

const CARD_FIELDS = [
  'photo_path',
  'plating_instructions_ar',
  'plating_instructions_en',
  'serving_vessel',
  'prep_time_minutes',
  'cook_time_minutes',
] as const;

function changes<T extends object>(
  before: T | undefined,
  after: T | undefined,
  fields: readonly string[],
): FieldChange[] {
  const list: FieldChange[] = [];

  for (const field of fields) {
    const a = (before as Record<string, unknown> | undefined)?.[field] ?? null;
    const b = (after as Record<string, unknown> | undefined)?.[field] ?? null;

    if (JSON.stringify(a) !== JSON.stringify(b))
      list.push({ field, before: a, after: b });
  }

  return list;
}

function summary(line: RecipeIngredient): IngredientSummary {
  return {
    inventory_item_id: line.inventory_item_id,
    item_name: line.item_name,
    net_qty: line.net_qty,
    uom_code: line.uom_code,
    shrinkage_pct: line.shrinkage_pct,
    is_optional: line.is_optional,
  };
}

/*
 * RCP B-4b — recipe change log (FR-RCP-010), temporary: built from the
 * data the recipe tables keep until the system audit log exists
 * (decision 2026-10-12). The version comparison shows only what changed.
 */
@Injectable()
export class RecipeHistoryService {
  constructor(
    private readonly repository: RecipeHistoryRepository,
    private readonly bookRepository: RecipeBookRepository,
    private readonly specCardRepository: RecipeSpecCardRepository,
  ) {}

  async history(
    recipeId: string,
    query: RecipeHistoryQueryDto,
    scope: DataScope,
  ): Promise<RecipeHistory> {
    await this.loadRecipe(recipeId, scope);

    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const result = await this.repository.events({
      recipe_id: recipeId,
      from: query.from,
      to: query.to,
      actor_user_id: query.actor_user_id,
      event_type: query.event_type,
      limit,
      offset: (page - 1) * limit,
    });

    return { ...result, page, limit };
  }

  async compare(
    recipeId: string,
    query: CompareVersionsQueryDto,
    scope: DataScope,
  ): Promise<VersionComparison> {
    await this.loadRecipe(recipeId, scope);

    const db = this.bookRepository.knex;
    const [from, to] = await Promise.all([
      this.bookRepository.findVersion(db, recipeId, query.from_version_id),
      this.bookRepository.findVersion(db, recipeId, query.to_version_id),
    ]);

    if (!from || !to) {
      throw new NotFoundException({
        code: 'VERSION_NOT_FOUND',
        message: 'Version was not found.',
      });
    }

    const lines = await this.bookRepository.listIngredients(db, [
      from.id,
      to.id,
    ]);
    const before = new Map(
      lines
        .filter((l) => l.version_id === from.id)
        .map((l) => [l.inventory_item_id, l]),
    );
    const after = new Map(
      lines
        .filter((l) => l.version_id === to.id)
        .map((l) => [l.inventory_item_id, l]),
    );
    const [fromCard, toCard] = await Promise.all([
      this.specCardRepository.findCard(db, from.id),
      this.specCardRepository.findCard(db, to.id),
    ]);

    return {
      from: this.versionRef(from),
      to: this.versionRef(to),
      fields: changes(from, to, VERSION_FIELDS),
      ingredients: {
        added: [...after.values()]
          .filter((l) => !before.has(l.inventory_item_id))
          .map(summary),
        removed: [...before.values()]
          .filter((l) => !after.has(l.inventory_item_id))
          .map(summary),
        changed: [...after.values()]
          .filter((l) => before.has(l.inventory_item_id))
          .map((l) => ({
            inventory_item_id: l.inventory_item_id,
            item_name: l.item_name,
            changes: changes(
              before.get(l.inventory_item_id),
              l,
              INGREDIENT_FIELDS,
            ),
          }))
          .filter((l) => l.changes.length > 0),
      },
      spec_card: changes(fromCard, toCard, CARD_FIELDS),
    };
  }

  private versionRef(version: RecipeVersion): {
    id: string;
    version_no: number;
    status: string;
  } {
    return {
      id: version.id,
      version_no: version.version_no,
      status: version.status,
    };
  }

  /*
   * A branch recipe outside the user's branches is "not found".
   */
  private async loadRecipe(id: string, scope: DataScope): Promise<Recipe> {
    const recipe = await this.bookRepository.findRecipe(
      this.bookRepository.knex,
      id,
    );

    if (
      !recipe ||
      (recipe.branch_id !== null && !isBranchInScope(scope, recipe.branch_id))
    ) {
      throw new NotFoundException({
        code: 'RECIPE_NOT_FOUND',
        message: 'Recipe was not found.',
      });
    }

    return recipe;
  }
}
