import { createHash } from 'crypto';
import { readFile } from 'fs/promises';
import { isAbsolute, join, relative, resolve } from 'path';

import {
  BadRequestException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import {
  PUBLIC_UPLOADS_PREFIX,
  publicUploadsRoot,
  removePublicFile,
  savePublicFile,
} from '../../common/uploads/public-uploads';
import { DatabaseService } from '../../database/database.service';

import { readPngInfo } from './geo-pass-util';
import { GeoSettingsService } from './geo-settings.service';
import {
  ASSET_FOLDER,
  ASSET_RULES,
  MAX_ASSET_BYTES,
  WALLET_ASSET_KINDS,
} from './geo-wallet.constants';
import { APP } from './geo.constants';
import type { WalletAssetKind, WalletAssetRow } from './geo.types';
import { NO_PASS_IMAGES } from './providers/wallet-providers';
import type { PassImages } from './providers/wallet-providers';

export interface UploadedPng {
  buffer: Buffer;
  mimetype: string;
  size: number;
  originalname?: string;
}

export interface AssetView {
  kind: WalletAssetKind;
  uploaded: boolean;
  required: boolean;
  recommended_size: string;
  url: string | null;
  absolute_url: string | null;
  width: number | null;
  height: number | null;
  bytes: number | null;
  uploaded_at: Date | null;
}

export interface AssetUrls {
  logo_url: string | null;
  hero_url: string | null;
}

export function parseAssetKind(value: string): WalletAssetKind {
  const found = WALLET_ASSET_KINDS.find((k) => k === value);

  if (!found) {
    throw new BadRequestException({
      code: 'GEO_ASSET_KIND_INVALID',
      message: 'kind must be logo, icon or strip.',
    });
  }

  return found;
}

/*
 * The pass artwork. Files go to the shared public uploads folder (the same
 * pattern as the menu images; Google must be able to fetch them over https),
 * the table keeps the relative path and the image size. PNG only. The server
 * does not resize: upload at the recommended size.
 */
@Injectable()
export class GeoWalletAssetsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly settings: GeoSettingsService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  private rows(): Promise<WalletAssetRow[]> {
    return this.db()('mkt_geo_wallet_assets')
      .withSchema(APP)
      .select<WalletAssetRow[]>('*');
  }

  private async baseUrl(): Promise<string | null> {
    const base = (await this.settings.get()).public_base_url;

    return base ? base.replace(/\/+$/, '') : null;
  }

  async list(): Promise<{
    items: AssetView[];
    max_bytes: number;
    format: string;
  }> {
    const rows = await this.rows();
    const base = await this.baseUrl();
    const items: AssetView[] = WALLET_ASSET_KINDS.map((kind) => {
      const row = rows.find((r) => r.kind === kind);
      const rule = ASSET_RULES[kind];
      const url = row ? `${PUBLIC_UPLOADS_PREFIX}${row.file_path}` : null;

      return {
        kind,
        uploaded: row !== undefined,
        required: rule.required,
        recommended_size: rule.recommended,
        url,
        absolute_url: url && base ? `${base}${url}` : null,
        width: row ? row.width : null,
        height: row ? row.height : null,
        bytes: row ? row.bytes : null,
        uploaded_at: row ? row.uploaded_at : null,
      };
    });

    return { items, max_bytes: MAX_ASSET_BYTES, format: 'image/png' };
  }

  async upload(
    kind: WalletAssetKind,
    file: UploadedPng | undefined,
    user: AuthenticatedUserContext,
  ): Promise<{ asset: AssetView; warnings: string[] }> {
    if (!file || file.buffer.length === 0) {
      throw new UnprocessableEntityException({
        code: 'GEO_ASSET_REQUIRED',
        message: 'Send the image in the "file" field (multipart/form-data).',
      });
    }

    if (file.buffer.length > MAX_ASSET_BYTES) {
      throw new UnprocessableEntityException({
        code: 'IMAGE_TOO_LARGE',
        message: 'The image is larger than 1 MB; compress it and try again.',
        max_bytes: MAX_ASSET_BYTES,
      });
    }

    const info = readPngInfo(file.buffer);

    if (file.mimetype !== 'image/png' || !info) {
      throw new UnprocessableEntityException({
        code: 'GEO_ASSET_NOT_PNG',
        message: 'Wallet pass images must be PNG files.',
      });
    }

    const rule = ASSET_RULES[kind];
    const ratio = info.width / info.height;

    if (
      info.width < rule.min_width ||
      info.width > rule.max_width ||
      ratio < rule.min_ratio - 0.01 ||
      ratio > rule.max_ratio + 0.01
    ) {
      throw new UnprocessableEntityException({
        code: 'GEO_ASSET_SIZE_INVALID',
        message: `The ${kind} image is ${info.width}x${info.height}; recommended ${rule.recommended}, width ${rule.min_width}-${rule.max_width}px, width/height ratio ${rule.min_ratio}-${rule.max_ratio}.`,
        recommended: rule.recommended,
      });
    }

    const warnings: string[] = [];

    if (kind === 'icon' && info.width < 87) {
      warnings.push(
        'The icon is smaller than 87x87; it will look blurry on 3x phones.',
      );
    }

    if (kind === 'logo' && info.width < 320) {
      warnings.push(
        'The logo is narrower than 320 px; it will look blurry on 2x phones.',
      );
    }

    const previous = await this.db()('mkt_geo_wallet_assets')
      .withSchema(APP)
      .where({ kind })
      .select<WalletAssetRow[]>('*')
      .first();
    const path = await savePublicFile(file.buffer, ASSET_FOLDER, '.png');

    await this.db()('mkt_geo_wallet_assets')
      .withSchema(APP)
      .insert({
        kind,
        file_path: path,
        mime: 'image/png',
        width: info.width,
        height: info.height,
        bytes: file.buffer.length,
        sha256: createHash('sha256').update(file.buffer).digest('hex'),
        uploaded_by: user.claims.sub,
      })
      .onConflict('kind')
      .merge({
        file_path: path,
        mime: 'image/png',
        width: info.width,
        height: info.height,
        bytes: file.buffer.length,
        sha256: createHash('sha256').update(file.buffer).digest('hex'),
        uploaded_by: user.claims.sub,
        uploaded_at: this.db().fn.now(),
      });

    if (previous) await removePublicFile(previous.file_path);

    const view = (await this.list()).items.find((i) => i.kind === kind);

    if (!view) throw new Error('asset row was not saved');

    return { asset: view, warnings };
  }

  async remove(kind: WalletAssetKind): Promise<{ deleted: true }> {
    const row = await this.db()('mkt_geo_wallet_assets')
      .withSchema(APP)
      .where({ kind })
      .select<WalletAssetRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'GEO_ASSET_NOT_FOUND',
        message: 'No image was uploaded for this kind.',
      });
    }

    await this.db()('mkt_geo_wallet_assets')
      .withSchema(APP)
      .where({ kind })
      .delete();
    await removePublicFile(row.file_path);

    return { deleted: true };
  }

  private async readBytes(
    row: WalletAssetRow | undefined,
  ): Promise<Buffer | null> {
    if (!row) return null;

    const root = publicUploadsRoot();
    const absolute = resolve(root, row.file_path);
    const fromRoot = relative(root, absolute);

    if (fromRoot.startsWith('..') || isAbsolute(fromRoot)) return null;

    try {
      return await readFile(join(root, fromRoot));
    } catch {
      /* the file was removed from disk: fall back to the generated block */
      return null;
    }
  }

  /* the artwork bytes for the Apple pass (null = generated colour block) */
  async images(): Promise<PassImages> {
    const rows = await this.rows();

    if (rows.length === 0) return NO_PASS_IMAGES;

    return {
      icon: await this.readBytes(rows.find((r) => r.kind === 'icon')),
      logo: await this.readBytes(rows.find((r) => r.kind === 'logo')),
      strip: await this.readBytes(rows.find((r) => r.kind === 'strip')),
    };
  }

  /* public https addresses for the Google class (null without an https public_base_url) */
  async urls(): Promise<AssetUrls> {
    const base = await this.baseUrl();

    /* Google only fetches https addresses */
    if (!base || !base.startsWith('https://'))
      return { logo_url: null, hero_url: null };

    const rows = await this.rows();
    const urlOf = (kind: WalletAssetKind): string | null => {
      const row = rows.find((r) => r.kind === kind);

      return row ? `${base}${PUBLIC_UPLOADS_PREFIX}${row.file_path}` : null;
    };

    /* Google shows the logo next to the title; the icon is the fallback */
    return {
      logo_url: urlOf('logo') ?? urlOf('icon'),
      hero_url: urlOf('strip'),
    };
  }
}
