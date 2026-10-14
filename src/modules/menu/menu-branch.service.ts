import { Injectable, NotFoundException } from '@nestjs/common';

import { assertBranchInScope } from '../../auth/authorization/data-scope';
import type { DataScope } from '../../auth/authorization/data-scope';

import { MenuAvailabilityService } from './menu-availability.service';
import { MenuCombosRepository } from './menu-combos.repository';
import type {
  BranchMenu,
  BranchMenuCategory,
  BranchMenuCombo,
  BranchMenuItem,
} from './menu-combos.types';
import { MenuConfigRepository } from './menu-config.repository';
import type { SalesChannel } from './menu-config.types';
import { MenuModifiersService } from './menu-modifiers.service';
import { MenuPricingService } from './menu-pricing.service';
import { categoryTaxGroup } from './menu-tax.helpers';
import { MenuRepository } from './menu.repository';

/*
 * The menu ready to sell for one branch and channel (what the POS,
 * kiosk and QR order will read): effective price, tax group, available
 * now (schedule, 86'd), modifier groups without the options switched
 * off in the branch, and combos.
 */
@Injectable()
export class MenuBranchService {
  constructor(
    private readonly menuRepository: MenuRepository,
    private readonly combosRepository: MenuCombosRepository,
    private readonly configRepository: MenuConfigRepository,
    private readonly pricingService: MenuPricingService,
    private readonly availabilityService: MenuAvailabilityService,
    private readonly modifiersService: MenuModifiersService,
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

    const now = await this.configRepository.localNow(
      branch.timezone_code ?? 'UTC',
    );
    const items = await this.combosRepository.listBranchItems(branchId, false);
    const ids = items.map((item) => item.id);
    const prices = await this.pricingService.resolvePrices(
      items,
      branchId,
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

    const menuItems = new Map<
      string,
      BranchMenuItem & { category_id: string }
    >();

    for (const item of items) {
      const price = prices.find((row) => row.item_id === item.id);
      const state = availability.find((row) => row.item_id === item.id);
      const modifierGroups = links
        .filter((link) => link.item_id === item.id)
        .flatMap((link) => {
          const group = groups.find((row) => row.id === link.modifier_group_id);

          if (!group) return [];

          return [
            {
              id: group.id,
              name: group.name,
              min_select: group.min_select,
              max_select: group.max_select,
              is_required: group.is_required,
              display_order: link.display_order,
              options: group.options
                .filter((option) => !disabled.has(option.id))
                .map((option) => ({
                  id: option.id,
                  name: option.name,
                  price_delta: option.price_delta,
                  sort_order: option.sort_order,
                })),
            },
          ];
        });

      let reason: string | null = state?.reason ?? null;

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
        description: item.description,
        sku: item.sku,
        sort_order: item.sort_order,
        is_featured: item.is_featured,
        badge_label: item.badge_label,
        has_image: item.has_image,
        image_url: item.image_url,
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

    const combos = await this.combos(branchId, menuItems, includeUnavailable);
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
      local_time: now.time.slice(0, 5),
      local_day_of_week: now.dow,
      categories,
      combos,
    };
  }

  private async categories(
    branchId: string,
    items: Map<string, BranchMenuItem & { category_id: string }>,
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

    const roots: BranchMenuCategory[] = [];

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
        .map((node) => {
          const { id, name, level, sort_order: sortOrder, items: own } = node;

          return {
            id,
            name,
            level,
            sort_order: sortOrder,
            items: own,
            children: prune(node.children),
          };
        })
        .filter(
          (node) =>
            node.items.length > 0 ||
            node.children.length > 0 ||
            comboCategories.has(node.id),
        );

    return prune(roots);
  }

  private async combos(
    branchId: string,
    items: Map<string, BranchMenuItem>,
    includeUnavailable: boolean,
  ): Promise<BranchMenuCombo[]> {
    const combos = await this.combosRepository.listCombos({
      status: 'active',
      branch_id: branchId,
    });
    const taxCategories = await this.menuRepository.listCategories(true);
    const slots = await this.combosRepository.listSlots(
      this.combosRepository.knex,
      combos.map((combo) => combo.id),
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
          min_select: slot.min_select,
          max_select: slot.max_select,
          items: slotItems
            .filter((row) => row.combo_slot_id === slot.id)
            .map((row) => ({
              item_id: row.item_id,
              name: row.item_name,
              price_delta: row.price_delta,
              available: items.get(row.item_id)?.available ?? false,
            })),
        }));

      /*
       * FR-MNU-009: hidden when a required slot has fewer available
       * items than its minimum.
       */
      const available = comboSlots.every(
        (slot) =>
          slot.min_select === 0 ||
          slot.items.filter((item) => item.available).length >= slot.min_select,
      );

      return {
        id: combo.id,
        name: combo.name,
        description: combo.description,
        category_id: combo.category_id,
        base_price: combo.base_price,
        tax_group_code:
          combo.default_tax_group_code ??
          categoryTaxGroup(taxCategories, combo.category_id),
        sort_order: combo.sort_order,
        is_featured: combo.is_featured,
        badge_label: combo.badge_label,
        available,
        slots: comboSlots,
      };
    });

    return includeUnavailable
      ? result
      : result.filter((combo) => combo.available);
  }
}
