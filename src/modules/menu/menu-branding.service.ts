import {
  BadRequestException,
  ConflictException,
  Injectable,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import { publicUrl } from '../../common/uploads/public-uploads';

import { MenuBrandingRepository } from './menu-branding.repository';
import { BRANDING_IMAGE_SLOTS } from './menu-branding.types';
import type {
  BrandingImageSlot,
  BrandingResponse,
  BrandingRow,
  BrandingView,
} from './menu-branding.types';
import { validateBranding } from './menu-branding.validator';
import { removeCheckedImage, saveCheckedImage } from './menu-checked-image';
import { MenuChangesService } from './menu-changes.service';
import { MenuLocaleService } from './menu-locale.service';
import type { UploadedImage } from './menu.types';

export const MAX_BRANDING_IMAGE_SIZE = 5 * 1024 * 1024;

const BRANDING_FOLDER = 'menu/branding';

export type LogoVariant = 'light' | 'dark';

function noDraft(): ConflictException {
  return new ConflictException({
    statusCode: 409,
    code: 'BRANDING_NO_DRAFT',
    message: 'There is no draft; save the branding first.',
  });
}

function toView(row: BrandingRow): BrandingView {
  return {
    ...row.settings,
    version: row.version,
    status: row.status,
    logo_url: publicUrl(row.logo_path),
    logo_dark_url: publicUrl(row.logo_dark_path),
    cover_url: publicUrl(row.cover_path),
    updated_at: row.updated_at,
    updated_by_name: row.updated_by_name,
    published_at: row.published_at,
    published_by_name: row.published_by_name,
  };
}

function pathsOf(row: BrandingRow | null): string[] {
  if (!row) return [];

  const paths: string[] = [];

  for (const slot of BRANDING_IMAGE_SLOTS) {
    const path = row[slot];

    if (path) paths.push(path);
  }

  return paths;
}

/*
 * Menu branding (frontend request 2026-11-01): the restaurant designs
 * the look of its menu once. Every edit is a DRAFT (customers do not
 * see it); "publish" turns the draft into the PUBLISHED version.
 * One published row + one draft row at most; the settings of each are
 * one JSONB document.
 * Files: a file of the published version is never deleted while it is
 * published (the customer still sees it).
 */
@Injectable()
export class MenuBrandingService {
  constructor(
    private readonly repository: MenuBrandingRepository,
    private readonly locale: MenuLocaleService,
    private readonly changes: MenuChangesService,
  ) {}

  async get(): Promise<BrandingResponse> {
    const rows = await this.repository.list();
    const published = rows.find((row) => row.status === 'published');
    const draft = rows.find((row) => row.status === 'draft');

    return {
      menu_languages: (await this.locale.settings()).menu_languages,
      published: published ? toView(published) : null,
      draft: draft ? toView(draft) : null,
    };
  }

  /*
   * PUT draft: replaces the whole draft. The first draft after a
   * publish (or a discard) copies the image links of the published
   * version.
   */
  async saveDraft(body: unknown, userId: string): Promise<BrandingResponse> {
    const languages = (await this.locale.settings()).menu_languages;
    const settings = validateBranding(body, languages);

    await this.assertBuilderBranches(settings);

    await this.repository.knex.transaction(async (trx) => {
      await this.repository.lock(trx);

      const draft = await this.repository.find('draft', trx);

      if (draft) {
        await this.repository.updateSettings(trx, draft.id, settings, userId);
        return;
      }

      const published = await this.repository.find('published', trx);

      await this.repository.insertDraft(trx, {
        version: (published?.version ?? 0) + 1,
        settings,
        logo_path: published?.logo_path ?? null,
        logo_dark_path: published?.logo_dark_path ?? null,
        cover_path: published?.cover_path ?? null,
        updated_by: userId,
      });
    });

    return this.get();
  }

  /* E1: every branch id of digital.builder_branches must exist */
  private async assertBuilderBranches(
    settings: Record<string, unknown>,
  ): Promise<void> {
    const digital = settings.digital as Record<string, unknown> | undefined;
    const ids = digital?.builder_branches;

    if (!Array.isArray(ids) || ids.length === 0) return;

    const found = await this.repository
      .knex('branches')
      .withSchema('app')
      .whereIn('id', ids as string[])
      .select<{ id: string }[]>('id');
    const known = new Set(found.map((b) => b.id));
    const missing = (ids as string[]).filter((id) => !known.has(id));

    if (missing.length > 0) {
      throw new UnprocessableEntityException({
        statusCode: 422,
        code: 'BRANCH_NOT_FOUND',
        message: 'Some branches in digital.builder_branches do not exist.',
        details: missing.map((id) => ({ branch_id: id })),
      });
    }
  }

  uploadLogo(
    variant: LogoVariant,
    file: UploadedImage | undefined,
    userId: string,
  ): Promise<BrandingResponse> {
    return this.uploadImage(
      variant === 'dark' ? 'logo_dark_path' : 'logo_path',
      file,
      userId,
    );
  }

  removeLogo(variant: LogoVariant, userId: string): Promise<BrandingResponse> {
    return this.removeImage(
      variant === 'dark' ? 'logo_dark_path' : 'logo_path',
      userId,
    );
  }

  uploadCover(
    file: UploadedImage | undefined,
    userId: string,
  ): Promise<BrandingResponse> {
    return this.uploadImage('cover_path', file, userId);
  }

  removeCover(userId: string): Promise<BrandingResponse> {
    return this.removeImage('cover_path', userId);
  }

  /*
   * POST publish: the draft becomes the published version, `draft`
   * returns null. Files only the old published version used are
   * deleted.
   */
  async publish(userId: string): Promise<BrandingResponse> {
    const orphans = await this.repository.knex.transaction(async (trx) => {
      await this.repository.lock(trx);

      const draft = await this.repository.find('draft', trx);

      if (!draft) throw noDraft();

      const old = await this.repository.find('published', trx);

      if (old) await this.repository.deleteRow(trx, old.id);

      await this.repository.markPublished(trx, draft.id, userId);

      const kept = pathsOf(draft);

      return pathsOf(old).filter((path) => !kept.includes(path));
    });

    await this.removeFiles(orphans);
    await this.changes.touch(null);

    return this.get();
  }

  /*
   * POST draft/discard: the draft goes, the published version stays.
   */
  async discard(): Promise<BrandingResponse> {
    const orphans = await this.repository.knex.transaction(async (trx) => {
      await this.repository.lock(trx);

      const draft = await this.repository.find('draft', trx);

      if (!draft) throw noDraft();

      const published = await this.repository.find('published', trx);

      await this.repository.deleteRow(trx, draft.id);

      const kept = pathsOf(published);

      return pathsOf(draft).filter((path) => !kept.includes(path));
    });

    await this.removeFiles(orphans);

    return this.get();
  }

  /* ------------------------------ images -------------------------- */

  private async uploadImage(
    slot: BrandingImageSlot,
    file: UploadedImage | undefined,
    userId: string,
  ): Promise<BrandingResponse> {
    const saved = await saveCheckedImage(file, {
      folder: BRANDING_FOLDER,
      maxBytes: MAX_BRANDING_IMAGE_SIZE,
      allowed: ['png', 'jpeg', 'webp'],
    });
    let orphan: string | null = null;

    try {
      orphan = await this.repository.knex.transaction(async (trx) => {
        await this.repository.lock(trx);

        const draft = await this.ensureDraft(trx, userId);
        const published = await this.repository.find('published', trx);
        const old = draft[slot];

        await this.repository.setImage(trx, draft.id, slot, saved, userId);

        return old && !pathsOf(published).includes(old) ? old : null;
      });
    } catch (error) {
      await removeCheckedImage(saved);
      throw error;
    }

    await this.removeFiles(orphan ? [orphan] : []);

    return this.get();
  }

  /*
   * Removing something that is not there is not an error. The file of
   * the published version stays on disk.
   */
  private async removeImage(
    slot: BrandingImageSlot,
    userId: string,
  ): Promise<BrandingResponse> {
    const orphan = await this.repository.knex.transaction(async (trx) => {
      await this.repository.lock(trx);

      const draft = await this.ensureDraft(trx, userId);
      const published = await this.repository.find('published', trx);
      const old = draft[slot];

      if (!old) return null;

      await this.repository.setImage(trx, draft.id, slot, null, userId);

      return pathsOf(published).includes(old) ? null : old;
    });

    await this.removeFiles(orphan ? [orphan] : []);

    return this.get();
  }

  /*
   * The draft; when there is none, a copy of the published version
   * (409 BRANDING_NO_DRAFT when there is no published version either).
   */
  private async ensureDraft(
    trx: Knex.Transaction,
    userId: string,
  ): Promise<BrandingRow> {
    const draft = await this.repository.find('draft', trx);

    if (draft) return draft;

    const published = await this.repository.find('published', trx);

    if (!published) throw noDraft();

    await this.repository.insertDraft(trx, {
      version: published.version + 1,
      settings: published.settings,
      logo_path: published.logo_path,
      logo_dark_path: published.logo_dark_path,
      cover_path: published.cover_path,
      updated_by: userId,
    });

    const created = await this.repository.find('draft', trx);

    if (!created) throw noDraft();

    return created;
  }

  private async removeFiles(paths: string[]): Promise<void> {
    for (const path of paths) await removeCheckedImage(path);
  }
}

export function parseVariant(value: string | undefined): LogoVariant {
  if (value !== 'light' && value !== 'dark') {
    throw new BadRequestException({
      statusCode: 400,
      message: ['variant must be one of the following values: light, dark'],
      error: 'Bad Request',
      field: 'variant',
    });
  }

  return value;
}
