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
import { publicUrl } from '../../common/uploads/public-uploads';
import { saveMenuImage } from '../menu/menu-image-storage';
import { MenuLocaleService } from '../menu/menu-locale.service';
import type { UploadedImage } from '../menu/menu.types';

import { UpdateSpecCardDto } from './dto/spec-card.dto';
import { RecipeBookRepository } from './recipe-book.repository';
import type { Recipe, RecipeVersion } from './recipe-book.types';
import { RecipeSpecCardRepository } from './recipe-spec-card.repository';
import type { SpecCard } from './recipe-spec-card.types';

type Db = Knex | Knex.Transaction;
type Assignments = AuthorizationAssignment[];

const SPEC_CARD_FOLDER = 'recipes/spec-cards';

const TEXT_FIELDS = ['serving_vessel'] as const;
const TIME_FIELDS = ['prep_time_minutes', 'cook_time_minutes'] as const;

/*
 * RCP B-4b — spec card (FR-RCP-014). Plating data does not change the
 * cost, so it is edited directly on the current approved version or on
 * the open draft (no approval). A superseded version is history.
 */
@Injectable()
export class RecipeSpecCardService {
  constructor(
    private readonly repository: RecipeSpecCardRepository,
    private readonly bookRepository: RecipeBookRepository,
    private readonly locale: MenuLocaleService,
  ) {}

  async get(
    recipeId: string,
    versionId: string | undefined,
  ): Promise<SpecCard> {
    const db = this.repository.knex;
    const recipe = await this.loadRecipe(db, recipeId);
    const version = await this.loadVersion(db, recipe, versionId);

    return this.view(db, recipe, version);
  }

  async update(
    recipeId: string,
    versionId: string | undefined,
    dto: UpdateSpecCardDto,
    assignments: Assignments,
    actorUserId: string,
  ): Promise<SpecCard> {
    const data: Record<string, unknown> = { updated_by: actorUserId };

    for (const field of TEXT_FIELDS) {
      if (dto[field] !== undefined) data[field] = dto[field]?.trim() || null;
    }
    for (const field of TIME_FIELDS) {
      if (dto[field] !== undefined) data[field] = dto[field];
    }

    const target = await this.repository.knex.transaction(async (trx) => {
      const { version } = await this.loadWritable(
        trx,
        recipeId,
        versionId,
        assignments,
      );

      if (
        dto.plating_instructions !== undefined ||
        dto.plating_instructions_ar !== undefined ||
        dto.plating_instructions_en !== undefined
      ) {
        const card = await this.repository.findCard(trx, version.id);
        const map: Record<string, string> = {
          ...(card?.plating_instructions ?? {}),
        };
        const legacy: [string, string | null | undefined][] = [
          ['ar', dto.plating_instructions_ar],
          ['en', dto.plating_instructions_en],
        ];

        for (const [language, value] of legacy) {
          if (value === undefined) continue;
          if (value?.trim()) map[language] = value.trim();
          else delete map[language];
        }

        const merged =
          dto.plating_instructions === undefined
            ? { map }
            : this.locale.mergeTranslations(
                await this.locale.settings(trx),
                map,
                undefined,
                dto.plating_instructions,
                {
                  field: 'plating_instructions',
                  required: false,
                  maxLength: 4000,
                },
              );
        const result = merged?.map ?? map;

        data.plating_instructions = result;
        data.plating_instructions_ar = result.ar ?? null;
        data.plating_instructions_en = result.en ?? null;
      }

      if (dto.preparation_steps !== undefined) {
        const card = await this.repository.findCard(trx, version.id);
        const merged = this.locale.mergeTranslations(
          await this.locale.settings(trx),
          card?.preparation_steps ?? {},
          undefined,
          dto.preparation_steps,
          {
            field: 'preparation_steps',
            required: false,
            maxLength: 4000,
          },
        );

        data.preparation_steps = merged?.map ?? card?.preparation_steps ?? {};
      }

      await this.repository.upsertCard(trx, version.id, data);

      return version.id;
    });

    return this.get(recipeId, target);
  }

  async setPhoto(
    recipeId: string,
    versionId: string | undefined,
    file: UploadedImage | undefined,
    assignments: Assignments,
    actorUserId: string,
  ): Promise<SpecCard> {
    if (!file) {
      throw new UnprocessableEntityException({
        code: 'IMAGE_REQUIRED',
        message: 'Send the photo in the "file" field.',
      });
    }

    const db = this.repository.knex;
    const { version } = await this.loadWritable(
      db,
      recipeId,
      versionId,
      assignments,
    );
    const saved = await saveMenuImage(file, SPEC_CARD_FOLDER);

    await this.repository.upsertCard(db, version.id, {
      photo_path: saved.path,
      updated_by: actorUserId,
    });

    return this.get(recipeId, version.id);
  }

  /*
   * The file is kept: copied versions may still show it.
   */
  async removePhoto(
    recipeId: string,
    versionId: string | undefined,
    assignments: Assignments,
    actorUserId: string,
  ): Promise<SpecCard> {
    const db = this.repository.knex;
    const { version } = await this.loadWritable(
      db,
      recipeId,
      versionId,
      assignments,
    );

    await this.repository.upsertCard(db, version.id, {
      photo_path: null,
      updated_by: actorUserId,
    });

    return this.get(recipeId, version.id);
  }

  /* ------------------------------ helpers ------------------------- */

  private async view(
    db: Db,
    recipe: Recipe,
    version: RecipeVersion & { yield_uom_code: string },
  ): Promise<SpecCard> {
    const card = await this.repository.findCard(db, version.id);
    const portion = version.portion_size
      ? new Decimal(version.portion_size)
      : null;
    const tolerance = portion
      ? portion.mul(version.portion_tolerance_pct).div(100)
      : null;
    const prep = card?.prep_time_minutes ?? null;
    const cook = card?.cook_time_minutes ?? null;

    return {
      recipe_id: recipe.id,
      recipe_name: recipe.name,
      recipe_names: recipe.names,
      version_id: version.id,
      version_no: version.version_no,
      version_status: version.status,
      has_card: !!card,
      photo_url: publicUrl(card?.photo_path ?? null),
      plating_instructions: card?.plating_instructions ?? {},
      plating_instructions_ar: card?.plating_instructions_ar ?? null,
      plating_instructions_en: card?.plating_instructions_en ?? null,
      preparation_steps:
        card?.preparation_steps &&
        Object.keys(card.preparation_steps).length > 0
          ? card.preparation_steps
          : null,
      serving_vessel: card?.serving_vessel ?? null,
      prep_time_minutes: prep,
      cook_time_minutes: cook,
      total_time_minutes:
        prep === null && cook === null ? null : (prep ?? 0) + (cook ?? 0),
      yield_qty: version.yield_qty,
      yield_uom_code: version.yield_uom_code,
      portion_size: version.portion_size,
      portion_uom_code: await this.repository.unitCode(
        db,
        version.portion_uom_id,
      ),
      portion_min:
        portion && tolerance ? portion.minus(tolerance).toFixed(4) : null,
      portion_max:
        portion && tolerance ? portion.plus(tolerance).toFixed(4) : null,
      updated_by: card?.updated_by ?? null,
      updated_at: card?.updated_at ?? null,
    };
  }

  private async loadRecipe(db: Db, id: string): Promise<Recipe> {
    const recipe = await this.bookRepository.findRecipe(db, id);

    if (!recipe)
      throw new NotFoundException({
        code: 'RECIPE_NOT_FOUND',
        message: 'Recipe was not found.',
      });

    return recipe;
  }

  private async loadVersion(
    db: Db,
    recipe: Recipe,
    versionId: string | undefined,
  ): Promise<RecipeVersion & { yield_uom_code: string }> {
    const id =
      versionId ??
      recipe.current_version_id ??
      (await this.bookRepository.findOpenVersion(db, recipe.id))?.id;
    const version = id
      ? await this.bookRepository.findVersion(db, recipe.id, id)
      : undefined;

    if (!version) {
      throw new NotFoundException({
        code: 'VERSION_NOT_FOUND',
        message: 'Version was not found.',
      });
    }

    return version;
  }

  private async loadWritable(
    db: Db,
    recipeId: string,
    versionId: string | undefined,
    assignments: Assignments,
  ): Promise<{
    recipe: Recipe;
    version: RecipeVersion & { yield_uom_code: string };
  }> {
    const recipe = await this.loadRecipe(db, recipeId);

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

    const version = await this.loadVersion(db, recipe, versionId);

    if (version.status === 'superseded') {
      throw new ConflictException({
        code: 'VERSION_SUPERSEDED',
        message:
          'An old version is history; edit the card of the current version.',
      });
    }

    return { recipe, version };
  }
}
