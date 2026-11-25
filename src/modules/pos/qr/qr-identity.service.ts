import { Injectable } from '@nestjs/common';

import { publicUrl } from '../../../common/uploads/public-uploads';
import { DatabaseService } from '../../../database/database.service';

import { APP } from './qr.constants';

interface BrandingPublishedRow {
  version: number;
  settings: Record<string, unknown>;
  logo_path: string | null;
  logo_dark_path: string | null;
  cover_path: string | null;
  updated_at: Date;
  published_at: Date | null;
}

export interface QrIdentity {
  restaurant_name: string | null;
  branding: Record<string, unknown> | null;
}

const TTL_MS = 10_000;

/*
 * Q1 - the identity every guest screen (table QR, public menu, kiosk) opens
 * with: the restaurant name and the PUBLISHED menu branding. Never the draft
 * and never the staff names (updated_by_name / published_by_name).
 */
@Injectable()
export class QrIdentityService {
  private cache: { at: number; value: QrIdentity } | null = null;

  constructor(private readonly databaseService: DatabaseService) {}

  private db() {
    return this.databaseService.getConnection();
  }

  async restaurantName(): Promise<string | null> {
    const row = await this.db()('restaurant_profile')
      .withSchema(APP)
      .select<{ name: string }[]>('name')
      .first();

    return row?.name ?? null;
  }

  async publishedBranding(): Promise<Record<string, unknown> | null> {
    const row = await this.db()('mnu_branding')
      .withSchema(APP)
      .where({ status: 'published' })
      .select<BrandingPublishedRow[]>(
        'version',
        'settings',
        'logo_path',
        'logo_dark_path',
        'cover_path',
        'updated_at',
        'published_at',
      )
      .first();

    if (!row) return null;

    return {
      ...row.settings,
      version: row.version,
      status: 'published',
      logo_url: publicUrl(row.logo_path),
      logo_dark_url: publicUrl(row.logo_dark_path),
      cover_url: publicUrl(row.cover_path),
      updated_at: row.updated_at,
      published_at: row.published_at,
    };
  }

  async get(): Promise<QrIdentity> {
    if (this.cache && Date.now() - this.cache.at < TTL_MS) {
      return this.cache.value;
    }

    const [restaurantName, branding] = await Promise.all([
      this.restaurantName(),
      this.publishedBranding(),
    ]);
    const value: QrIdentity = {
      restaurant_name: restaurantName,
      branding,
    };

    this.cache = { at: Date.now(), value };

    return value;
  }
}
