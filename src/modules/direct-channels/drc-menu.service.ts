import { Injectable, UnprocessableEntityException } from '@nestjs/common';
import type { Knex } from 'knex';

import type { DataScope } from '../../auth/authorization/data-scope';
import { DatabaseService } from '../../database/database.service';
import { publicUrl } from '../../common/uploads/public-uploads';
import { MenuBranchService } from '../menu/menu-branch.service';
import type {
  BranchMenu,
  BranchMenuCategory,
  BranchMenuItem,
} from '../menu/menu-combos.types';
import type { SalesChannel } from '../menu/menu-config.types';
import { QrVisitsService } from '../pos/qr/qr-visits.service';

import { DrcSettingsService } from './drc-settings.service';
import type { PublicMenuQueryDto } from './dto/drc-public.dto';
import type { SeoUpsertDto } from './dto/drc-admin.dto';
import { APP } from './drc.constants';
import type { BranchLite, BranchSettingsRow } from './drc.types';

/* the customer is public: the branch scope is the branch of the code */
const OPEN_SCOPE: DataScope = {
  all_branches: true,
  branch_ids: [],
  excluded_branch_ids: [],
};

const TTL_MS = 10_000;

interface SeoRow {
  entity_type: string;
  entity_id: string;
  locale: string;
  title: string | null;
  description: string | null;
  slug: string | null;
  keywords: string[];
  noindex: boolean;
}

interface BrandingPublishedRow {
  version: number;
  settings: Record<string, unknown>;
  logo_path: string | null;
  logo_dark_path: string | null;
  cover_path: string | null;
  updated_at: Date;
  published_at: Date | null;
}

export interface SeoView {
  title: string | null;
  description: string | null;
  slug: string | null;
  keywords: string[];
  noindex: boolean;
}

export type SeoMap = Record<string, Record<string, SeoView>>;

export function walkItems(
  categories: BranchMenuCategory[],
  visit: (item: BranchMenuItem, category: BranchMenuCategory) => void,
): void {
  for (const category of categories) {
    for (const item of category.items) visit(item, category);

    walkItems(category.children, visit);
  }
}

export function findItem(
  categories: BranchMenuCategory[],
  itemId: string,
): BranchMenuItem | null {
  let found: BranchMenuItem | null = null;

  walkItems(categories, (item) => {
    if (item.id === itemId) found = item;
  });

  return found;
}

function matches(item: BranchMenuItem, q: string): boolean {
  const needle = q.toLowerCase();
  const texts = [
    item.name,
    item.description ?? '',
    ...Object.values(item.names),
    ...Object.values(item.descriptions),
  ];

  return texts.some((text) => text.toLowerCase().includes(needle));
}

/*
 * FR-DRC-003 / 016 / 020 - the public branch menu: the SAME branch menu the
 * POS/QR read (prices, availability, modifiers) + the PUBLISHED branding
 * (never the draft, never staff names) + restaurant name + SEO + allergens.
 */
@Injectable()
export class DrcMenuService {
  private readonly cache = new Map<string, { at: number; menu: BranchMenu }>();

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly menuBranch: MenuBranchService,
    private readonly settings: DrcSettingsService,
    private readonly visits: QrVisitsService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* the raw branch menu for a sales channel (10 s cache) */
  async branchMenu(
    branchId: string,
    channel: SalesChannel,
  ): Promise<BranchMenu> {
    const key = `${branchId}:${channel}`;
    const hit = this.cache.get(key);

    if (hit && Date.now() - hit.at < TTL_MS) return hit.menu;

    const menu = await this.menuBranch.build(
      branchId,
      channel,
      true,
      OPEN_SCOPE,
    );

    this.cache.set(key, { at: Date.now(), menu });

    return menu;
  }

  async restaurantName(): Promise<string | null> {
    const row = await this.db()('restaurant_profile')
      .withSchema(APP)
      .select<{ name: string }[]>('name')
      .first();

    return row?.name ?? null;
  }

  /* the PUBLISHED branding only, without the staff names */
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

  async seoFor(ids: string[]): Promise<SeoMap> {
    const out: SeoMap = {};

    if (ids.length === 0) return out;

    const rows = await this.db()('drc_seo_meta')
      .withSchema(APP)
      .whereIn('entity_id', ids)
      .select<SeoRow[]>('*');

    for (const row of rows) {
      (out[row.entity_id] ??= {})[row.locale] = {
        title: row.title,
        description: row.description,
        slug: row.slug,
        keywords: row.keywords,
        noindex: row.noindex,
      };
    }

    return out;
  }

  async publicMenu(code: string, query: PublicMenuQueryDto) {
    /*
     * Q1: the QR / public-menu view (channel=qr_order or ?src=) shows the menu even
     * when the branch takes no online orders, defaults to the qr_order channel and
     * counts the visit by source. Everything else behaves as before.
     */
    /*
     * D18: an explicit channel other than qr_order (the online store sends
     * channel=delivery&src=social) is the ONLINE view: a branch that takes no
     * online orders answers 404 DRC_ONLINE_DISABLED exactly as without src.
     */
    const qrView =
      query.channel === 'qr_order' ||
      (query.src !== undefined && query.channel === undefined);
    const { branch, settings } = qrView
      ? await this.branchWithSettings(code)
      : await this.settings.onlineBranchByCode(code);
    const channel: SalesChannel =
      query.channel ?? (qrView ? 'qr_order' : 'delivery');

    if (query.src) await this.visits.record(branch.id, query.src);

    const full = await this.branchMenu(branch.id, channel);
    const menu = this.filter(full, query);
    const ids: string[] = [branch.id];

    walkItems(menu.categories, (item, category) => {
      ids.push(item.id, category.id);
    });

    const [restaurantName, branding, seo] = await Promise.all([
      this.restaurantName(),
      this.publishedBranding(),
      this.seoFor(ids),
    ]);

    return {
      branch_code: branch.code,
      branch_name: branch.name,
      restaurant_name: restaurantName,
      branch: this.branchView(branch, settings),
      branding,
      menu,
      seo,
      json_ld: this.jsonLd(restaurantName, branch, menu),
      allergen_disclosure: this.disclosure(settings, branch),
    };
  }

  private async branchWithSettings(
    code: string,
  ): Promise<{ branch: BranchLite; settings: BranchSettingsRow }> {
    const branch = await this.settings.branchByCode(code);

    return { branch, settings: await this.settings.get(branch.id) };
  }

  private branchView(branch: BranchLite, settings: BranchSettingsRow) {
    return {
      id: branch.id,
      code: branch.code,
      name: branch.name,
      currency_code: branch.currency_code,
      latitude: branch.latitude,
      longitude: branch.longitude,
      accepts: {
        delivery: settings.accept_delivery,
        pickup: settings.accept_pickup,
        dine_in: settings.accept_dine_in,
        scheduled: settings.accept_scheduled,
      },
      min_prep_minutes: settings.min_prep_minutes,
      payment: {
        cod: settings.cod_enabled,
        cod_max_amount: settings.cod_max_amount,
        online: settings.online_payment_enabled,
      },
      guest_checkout: settings.guest_checkout_enabled,
    };
  }

  /* BR-DRC-10: the notice the restaurant must show next to the allergens */
  disclosure(settings: BranchSettingsRow, branch: BranchLite) {
    return {
      required: settings.require_allergen_ack,
      country_code: branch.country_code,
      notice: settings.allergen_notice,
    };
  }

  private filter(menu: BranchMenu, query: PublicMenuQueryDto): BranchMenu {
    const q = query.q?.trim();
    const excluded = (query.exclude_allergens ?? '')
      .split(',')
      .map((a) => a.trim().toLowerCase())
      .filter((a) => a.length > 0);
    const hideUnavailable = query.include_unavailable === 'false';
    const keepItem = (item: BranchMenuItem): boolean => {
      if (hideUnavailable && !item.available) return false;
      if (q && !matches(item, q)) return false;

      return !item.allergens.some((a) =>
        excluded.includes(String(a).toLowerCase()),
      );
    };
    const prune = (cats: BranchMenuCategory[]): BranchMenuCategory[] => {
      const out: BranchMenuCategory[] = [];

      for (const cat of cats) {
        const children = prune(cat.children);
        const items = cat.items.filter(keepItem);

        if (items.length > 0 || children.length > 0) {
          out.push({ ...cat, items, children });
        }
      }

      return out;
    };
    let categories = menu.categories;

    if (query.category_id) {
      const pick = (cats: BranchMenuCategory[]): BranchMenuCategory | null => {
        for (const cat of cats) {
          if (cat.id === query.category_id) return cat;

          const inner = pick(cat.children);

          if (inner) return inner;
        }

        return null;
      };
      const one = pick(categories);

      categories = one ? [one] : [];
    }

    const filtered = prune(categories);
    const combos =
      q || excluded.length > 0 || query.category_id
        ? menu.combos.filter(
            (combo) =>
              (!query.category_id || combo.category_id === query.category_id) &&
              (!q ||
                [combo.name, ...Object.values(combo.names)].some((t) =>
                  t.toLowerCase().includes(q.toLowerCase()),
                )) &&
              !combo.allergens.some((a) =>
                excluded.includes(String(a).toLowerCase()),
              ),
          )
        : menu.combos;

    return {
      ...menu,
      categories: filtered,
      combos: hideUnavailable ? combos.filter((c) => c.available) : combos,
    };
  }

  /* schema.org Restaurant + Menu (the frontend only renders it) */
  private jsonLd(
    restaurantName: string | null,
    branch: BranchLite,
    menu: BranchMenu,
  ): Record<string, unknown> {
    const sections = menu.categories.map((cat) => ({
      '@type': 'MenuSection',
      name: cat.name,
      hasMenuItem: cat.items
        .filter((item) => item.price !== null)
        .map((item) => ({
          '@type': 'MenuItem',
          name: item.name,
          description: item.description ?? undefined,
          offers: {
            '@type': 'Offer',
            price: item.price,
            priceCurrency: menu.currency_code,
            availability: item.available
              ? 'https://schema.org/InStock'
              : 'https://schema.org/OutOfStock',
          },
          nutrition:
            item.calories === null
              ? undefined
              : {
                  '@type': 'NutritionInformation',
                  calories: `${item.calories} kcal`,
                },
        })),
    }));

    return {
      '@context': 'https://schema.org',
      '@type': 'Restaurant',
      name: restaurantName ?? branch.name,
      branchCode: branch.code,
      geo:
        branch.latitude !== null && branch.longitude !== null
          ? {
              '@type': 'GeoCoordinates',
              latitude: branch.latitude,
              longitude: branch.longitude,
            }
          : undefined,
      hasMenu: { '@type': 'Menu', hasMenuSection: sections },
    };
  }

  /* ---------------- SEO admin ---------------- */

  async upsertSeo(
    entityType: 'branch' | 'category' | 'item',
    entityId: string,
    dto: SeoUpsertDto,
    userId: string,
  ) {
    const table =
      entityType === 'branch'
        ? 'branches'
        : entityType === 'category'
          ? 'mnu_categories'
          : 'mnu_items';
    const exists = await this.db()(table)
      .withSchema(APP)
      .where({ id: entityId })
      .select<{ id: string }[]>('id')
      .first();

    if (!exists) {
      throw new UnprocessableEntityException({
        code: 'DRC_SEO_ENTITY_NOT_FOUND',
        message: `The ${entityType} was not found.`,
      });
    }

    const patch = {
      title: dto.title ?? null,
      description: dto.description ?? null,
      slug: dto.slug ?? null,
      keywords: JSON.stringify(dto.keywords ?? []),
      noindex: dto.noindex ?? false,
      updated_at: new Date(),
      updated_by: userId,
    };

    await this.db()('drc_seo_meta')
      .withSchema(APP)
      .insert({
        entity_type: entityType,
        entity_id: entityId,
        locale: dto.locale,
        ...patch,
      })
      .onConflict(['entity_type', 'entity_id', 'locale'])
      .merge(patch);

    return (await this.seoFor([entityId]))[entityId] ?? {};
  }

  async deleteSeo(
    entityType: 'branch' | 'category' | 'item',
    entityId: string,
    locale: string,
  ): Promise<{ deleted: boolean }> {
    const count = await this.db()('drc_seo_meta')
      .withSchema(APP)
      .where({ entity_type: entityType, entity_id: entityId, locale })
      .delete();

    return { deleted: count > 0 };
  }
}
