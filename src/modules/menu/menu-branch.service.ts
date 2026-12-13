import { Injectable, NotFoundException } from '@nestjs/common';

import { publicUrl } from '../../common/uploads/public-uploads';
import { assertBranchInScope } from '../../auth/authorization/data-scope';
import type { DataScope } from '../../auth/authorization/data-scope';

import { MenuAvailabilityService } from './menu-availability.service';
import { MenuBrandingRepository } from './menu-branding.repository';
import {
  builderEnabledAt,
  builderSetupOf,
  builderTemplate,
  isBuilderKind,
} from './menu-builder';
import { MenuChangesService } from './menu-changes.service';
import { MenuCombosRepository } from './menu-combos.repository';
import type {
  BranchMenu,
  BranchMenuCategory,
  BranchMenuCombo,
  BranchMenuItem,
  BranchMenuModifierGroup,
} from './menu-combos.types';
import { MenuConfigRepository } from './menu-config.repository';
import type { SalesChannel } from './menu-config.types';
import { soldOnChannel } from './menu-extras.helpers';
import { MenuLocaleService } from './menu-locale.service';
import { MenuModifiersService } from './menu-modifiers.service';
import {
  assertChannelEnabled,
  MenuPricingService,
} from './menu-pricing.service';
import { categoryTaxGroup } from './menu-tax.helpers';
import { MenuRepository } from './menu.repository';

type MenuEntry = BranchMenuItem & { category_id: string };

/*
 * The menu ready to sell for one branch and channel (what the POS,
 * kiosk and QR order read): names in the menu languages, the price in
 * the branch currency, tax group, available now (schedule, 86'd, price
 * missing), modifier groups without the options switched off in the
 * branch, and combos (priced and scheduled like items; their slot
 * items keep their own modifiers — decision 2026-10-20).
 */
/* E11: stored variant paths -> links */
function variantLinks(
  raw: unknown,
): Record<string, { url: string; width: number; height: number }> | null {
  if (typeof raw !== 'object' || raw === null) return null;

  const out: Record<string, { url: string; width: number; height: number }> =
    {};

  for (const [name, v] of Object.entries(
    raw as Record<string, { path: string; width: number; height: number }>,
  )) {
    out[name] = {
      url: publicUrl(v.path) ?? '',
      width: v.width,
      height: v.height,
    };
  }

  return out;
}

@Injectable()
export class MenuBranchService {
  constructor(
    private readonly menuRepository: MenuRepository,
    private readonly combosRepository: MenuCombosRepository,
    private readonly configRepository: MenuConfigRepository,
    private readonly pricingService: MenuPricingService,
    private readonly availabilityService: MenuAvailabilityService,
    private readonly modifiersService: MenuModifiersService,
    private readonly locale: MenuLocaleService,
    private readonly changes: MenuChangesService,
    private readonly branding: MenuBrandingRepository,
  ) {}

  async build(
    branchId: string,
    channel: SalesChannel,
    includeUnavailable: boolean,
    scope: DataScope,
  ): Promise<BranchMenu> {
    assertBranchInScope(scope, branchId);

    const branch = await this.configRepository.findBranch(branchId);

    if (!branch) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch was not found.',
      });
    }

    assertChannelEnabled(branch, channel);

    const settings = await this.locale.settings();
    const { version } = await this.changes.version();
    const now = await this.configRepository.localNow(
      branch.timezone_code ?? 'UTC',
    );
    /*
     * An item whose channels do not include this one is not on the menu
     * (like an archived item, not "unavailable").
     */
    const items = (
      await this.combosRepository.listBranchItems(branchId, false)
    ).filter((item) => soldOnChannel(item, channel));
    const ids = items.map((item) => item.id);
    const prices = await this.pricingService.resolvePrices(
      items,
      branch,
      channel,
    );
    const availability = await this.availabilityService.resolve(
      items,
      branchId,
    );
    const taxRows = await this.configRepository.listTaxGroups(ids);
    const taxCategories = await this.menuRepository.listCategories(true);
    const links = await this.combosRepository.listLinksForItems(ids);
    const groups = await this.modifiersService.list(false, [
      ...new Set(links.map((link) => link.modifier_group_id)),
    ]);
    const disabled = await this.combosRepository.disabledOptionIds(branchId);
    const galleries = await this.menuRepository.listImageUrlsForItems(ids);

    /* E2: the feature and the setups come from the PUBLISHED identity only */
    const published = await this.branding.find('published');
    const digital = (published?.settings?.digital ?? undefined) as
      Record<string, unknown> | undefined;
    const builderOn = builderEnabledAt(digital, branchId);

    const menuItems = new Map<string, MenuEntry>();

    for (const item of items) {
      const price = prices.find((row) => row.item_id === item.id);
      const state = availability.find((row) => row.item_id === item.id);
      const modifierGroups: BranchMenuModifierGroup[] = links
        .filter((link) => link.item_id === item.id)
        .flatMap((link) => {
          const group = groups.find((row) => row.id === link.modifier_group_id);

          if (!group) return [];

          return [
            {
              id: group.id,
              name: group.name,
              names: group.names,
              min_select: group.min_select,
              max_select: group.max_select,
              is_required: group.is_required,
              display_order: link.display_order,
              options: group.options
                .filter((option) => !disabled.has(option.id))
                .map((option) => ({
                  id: option.id,
                  name: option.name,
                  names: option.names,
                  price_delta: option.price_delta,
                  is_default: option.is_default,
                  sort_order: option.sort_order,
                  layer_art: option.layer_art ?? null,
                  layer_count: option.layer_count ?? null,
                  layer_image_url: option.layer_image_url ?? null,
                })),
            },
          ];
        });

      let reason: string | null = state?.reason ?? null;

      /*
       * 0.2 — no price in the branch currency: not sold here.
       */
      if (!reason && price?.source === 'missing') reason = 'price_missing';

      /*
       * A required group with fewer choices left than its minimum
       * (options switched off in the branch) blocks the item.
       */
      if (
        !reason &&
        modifierGroups.some(
          (group) =>
            group.min_select > 0 && group.options.length < group.min_select,
        )
      ) {
        reason = 'modifier_unavailable';
      }

      menuItems.set(item.id, {
        id: item.id,
        category_id: item.category_id,
        name: item.name,
        names: item.names,
        description: item.description,
        descriptions: item.descriptions,
        sku: item.sku,
        calories: item.calories,
        allergens: item.allergens ?? [],
        sort_order: item.sort_order,
        is_featured: item.is_featured,
        badge_label: item.badge_label,
        badge_labels: item.badge_labels ?? {},
        builder: item.builder ?? null,
        builder_template: this.templateOf(item.builder, builderOn, digital),
        builder_cover: item.builder_cover ?? null,
        has_image: item.has_image,
        image_url: item.image_url,
        image_variants: variantLinks(
          (item as { image_variants?: unknown }).image_variants,
        ),
        images: galleries.get(item.id) ?? [],
        is_open_price: item.is_open_price,
        price: price?.price ?? null,
        min_amount: price?.min_amount ?? null,
        max_amount: price?.max_amount ?? null,
        price_source: price?.source ?? 'base',
        tax_group_code:
          taxRows.find(
            (row) => row.item_id === item.id && row.channel === channel,
          )?.tax_group_code ??
          item.default_tax_group_code ??
          categoryTaxGroup(taxCategories, item.category_id),
        available: reason === null,
        unavailable_reason: reason,
        modifier_groups: modifierGroups,
      });
    }

    const combos = await this.combos(
      branch,
      channel,
      menuItems,
      includeUnavailable,
    );
    const comboCategories = new Set(
      combos.flatMap((combo) => (combo.category_id ? [combo.category_id] : [])),
    );
    const categories = await this.categories(
      branchId,
      menuItems,
      includeUnavailable,
      comboCategories,
    );

    return {
      branch_id: branchId,
      channel,
      currency_code: (
        branch.currency_code ?? settings.base_currency
      ).toUpperCase(),
      menu_languages: settings.menu_languages,
      menu_version: version,
      builder_enabled: builderOn,
      local_time: now.time.slice(0, 5),
      local_day_of_week: now.dow,
      categories,
      combos,
    };
  }

  /* E2: null when the item has no builder, the feature is off here, or the kind is not offered */
  private templateOf(
    kind: string | null | undefined,
    on: boolean,
    digital: Record<string, unknown> | undefined,
  ) {
    if (!on || !isBuilderKind(kind)) return null;

    const setup = builderSetupOf(digital, kind);

    return setup ? builderTemplate(kind, setup) : null;
  }

  private async categories(
    branchId: string,
    items: Map<string, MenuEntry>,
    includeUnavailable: boolean,
    comboCategories: Set<string>,
  ): Promise<BranchMenuCategory[]> {
    const rows = (await this.menuRepository.listCategories(false)).filter(
      (row) => row.branch_id === null || row.branch_id === branchId,
    );
    const nodes = new Map<
      string,
      BranchMenuCategory & { parent: string | null }
    >(
      rows.map((row) => [
        row.id,
        {
          id: row.id,
          name: row.name,
          names: row.names,
          has_image: row.has_image ?? false,
          image_url: row.image_url ?? null,
          level: row.level,
          sort_order: row.sort_order,
          parent: row.parent_category_id,
          items: [],
          children: [],
        },
      ]),
    );

    for (const item of items.values()) {
      if (!includeUnavailable && !item.available) continue;

      const { category_id: categoryId, ...rest } = item;
      nodes.get(categoryId)?.items.push(rest);
    }

    const roots: (BranchMenuCategory & { parent: string | null })[] = [];

    for (const node of nodes.values()) {
      const parent = node.parent ? nodes.get(node.parent) : undefined;

      if (parent) parent.children.push(node);
      else if (!node.parent) roots.push(node);
    }

    /*
     * Drop empty branches of the tree (no items, combos or children).
     */
    const prune = (list: BranchMenuCategory[]): BranchMenuCategory[] =>
      list
        .map((node) => ({
          id: node.id,
          name: node.name,
          names: node.names,
          has_image: node.has_image,
          image_url: node.image_url,
          level: node.level,
          sort_order: node.sort_order,
          items: node.items,
          children: prune(node.children),
        }))
        .filter(
          (node) =>
            node.items.length > 0 ||
            node.children.length > 0 ||
            comboCategories.has(node.id),
        );

    return prune(roots);
  }

  private async combos(
    branch: { id: string; currency_code: string },
    channel: SalesChannel,
    items: Map<string, MenuEntry>,
    includeUnavailable: boolean,
  ): Promise<BranchMenuCombo[]> {
    const combos = (
      await this.combosRepository.listCombos({
        status: 'active',
        branch_id: branch.id,
      })
    ).filter((combo) => soldOnChannel(combo, channel));
    const ids = combos.map((combo) => combo.id);
    const prices = await this.pricingService.resolvePrices(
      combos,
      branch,
      channel,
      'combo',
    );
    const schedule = await this.availabilityService.resolve(
      combos,
      branch.id,
      'combo',
    );
    const taxRows = await this.configRepository.listTaxGroups(ids, 'combo');
    const taxCategories = await this.menuRepository.listCategories(true);
    const slots = await this.combosRepository.listSlots(
      this.combosRepository.knex,
      ids,
    );
    const slotItems = await this.combosRepository.listSlotItems(
      this.combosRepository.knex,
      slots.map((slot) => slot.id),
    );

    const result: BranchMenuCombo[] = combos.map((combo) => {
      const comboSlots = slots
        .filter((slot) => slot.combo_id === combo.id)
        .map((slot) => ({
          id: slot.id,
          name: slot.name,
          names: slot.names,
          min_select: slot.min_select,
          max_select: slot.max_select,
          mode: slot.mode ?? null,
          included: slot.included ?? [],
          max_extra: slot.max_extra ?? 0,
          items: slotItems
            .filter((row) => row.combo_slot_id === slot.id)
            .map((row) => {
              const item = items.get(row.item_id);

              return {
                item_id: row.item_id,
                choice_id: row.choice_id,
                name: row.item_name,
                names: row.item_names,
                price_delta: row.price_delta,
                preset_modifiers: row.preset_modifiers ?? [],
                extra_price: row.extra_price,
                /*
                 * A slot item is chosen inside the combo: its own price
                 * does not matter, its availability does.
                 */
                available:
                  item !== undefined &&
                  (item.available ||
                    item.unavailable_reason === 'price_missing'),
                modifier_groups: item?.modifier_groups ?? [],
              };
            }),
        }));

      const price = prices.find((row) => row.item_id === combo.id);
      let reason: string | null =
        schedule.find((row) => row.item_id === combo.id)?.reason ?? null;

      if (!reason && price?.source === 'missing') reason = 'price_missing';

      /*
       * FR-MNU-009: hidden when a required slot has fewer available
       * items than its minimum.
       */
      const broken = reason
        ? undefined
        : comboSlots.find((slot) => {
            const live = slot.items.filter((item) => item.available);

            /* E7: v2 - a fixed slot needs every included choice, the others need one choice */
            if (slot.mode === 'fixed') {
              return !slot.included.every((entry) =>
                live.some((item) => item.choice_id === entry.choice_id),
              );
            }

            if (slot.mode !== null) return live.length < 1;

            return slot.min_select !== 0 && live.length < slot.min_select;
          });

      if (broken) {
        reason =
          broken.mode === 'fixed'
            ? 'component_unavailable'
            : 'slot_unavailable';
      }

      return {
        id: combo.id,
        name: combo.name,
        names: combo.names,
        description: combo.description,
        descriptions: combo.descriptions,
        category_id: combo.category_id,
        sku: combo.sku,
        calories: combo.calories,
        allergens: combo.allergens ?? [],
        has_image: combo.has_image ?? false,
        image_url: combo.image_url ?? null,
        base_price: combo.base_price,
        price: price?.price ?? null,
        price_source: price?.source ?? 'base',
        tax_group_code:
          taxRows.find(
            (row) => row.item_id === combo.id && row.channel === channel,
          )?.tax_group_code ??
          combo.default_tax_group_code ??
          categoryTaxGroup(taxCategories, combo.category_id),
        sort_order: combo.sort_order,
        is_featured: combo.is_featured,
        badge_label: combo.badge_label,
        badge_labels: combo.badge_labels ?? {},
        available: reason === null,
        unavailable_reason: reason,
        slots: comboSlots,
      };
    });

    return includeUnavailable
      ? result
      : result.filter((combo) => combo.available);
  }
}
