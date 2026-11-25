import { Injectable, UnprocessableEntityException } from '@nestjs/common';

import type { DataScope } from '../../../auth/authorization/data-scope';
import { MenuBranchService } from '../../menu/menu-branch.service';
import type {
  BranchMenu,
  BranchMenuCategory,
  BranchMenuItem,
} from '../../menu/menu-combos.types';
import type { SalesChannel } from '../../menu/menu-config.types';

import type { QrModifierDto } from './dto/qr-public.dto';
import { QR_CHANNEL } from './qr.constants';
import type { DraftModifier } from './qr.types';

/* the guest is public: the branch scope is the session's own branch */
const OPEN_SCOPE: DataScope = {
  all_branches: true,
  branch_ids: [],
  excluded_branch_ids: [],
};

const TTL_MS = 10_000;

function walk(
  categories: BranchMenuCategory[],
  itemId: string,
): BranchMenuItem | null {
  for (const category of categories) {
    const found = category.items.find((item) => item.id === itemId);

    if (found) return found;

    const inChild = walk(category.children, itemId);

    if (inChild) return inChild;
  }

  return null;
}

/*
 * F13 - the guest sees the SAME branch menu, prices and availability as the
 * POS, for the channel "qr_order". Required modifier groups are enforced
 * with the same rules and error codes as OrdersService.validateModifiers.
 */
@Injectable()
export class QrMenuService {
  private readonly cache = new Map<string, { at: number; menu: BranchMenu }>();

  constructor(private readonly menuBranch: MenuBranchService) {}

  /* Q1: `channel` defaults to qr_order; the kiosk asks for "kiosk" */
  async menu(
    branchId: string,
    channel: SalesChannel = QR_CHANNEL,
  ): Promise<BranchMenu> {
    const key = channel === QR_CHANNEL ? branchId : `${branchId}:${channel}`;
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

  /* a sellable item of the QR menu; throws the POS codes otherwise */
  async item(branchId: string, itemId: string): Promise<BranchMenuItem> {
    const menu = await this.menu(branchId);
    const item = walk(menu.categories, itemId);

    if (!item) {
      throw new UnprocessableEntityException({
        code: 'POS_ITEM_NOT_SOLD',
        message: 'This item is not on the menu of this branch.',
      });
    }

    if (!item.available) {
      throw new UnprocessableEntityException({
        code: 'POS_ITEM_UNAVAILABLE',
        message: 'The item is not available now.',
        reason: item.unavailable_reason,
      });
    }

    if (item.is_open_price) {
      throw new UnprocessableEntityException({
        code: 'QR_ITEM_OPEN_PRICE',
        message:
          'This item needs a price from the waiter and cannot be ordered here.',
      });
    }

    if (item.price === null) {
      throw new UnprocessableEntityException({
        code: 'POS_ITEM_NO_PRICE',
        message: 'The item has no price in this branch.',
      });
    }

    return item;
  }

  /* the same checks as the POS: membership, duplicates, min / max, required groups */
  validateModifiers(
    item: BranchMenuItem,
    selected: QrModifierDto[],
  ): DraftModifier[] {
    const seen = new Set<string>();
    const picked: DraftModifier[] = [];

    for (const selection of selected) {
      const group = item.modifier_groups.find(
        (g) => g.id === selection.group_id,
      );
      const option = group?.options.find((o) => o.id === selection.option_id);

      if (!group || !option) {
        throw new UnprocessableEntityException({
          code: 'POS_MODIFIER_INVALID',
          message: 'A selected modifier does not belong to this item.',
        });
      }

      if (seen.has(option.id)) {
        throw new UnprocessableEntityException({
          code: 'POS_MODIFIER_DUPLICATE',
          message: 'The same modifier option was selected twice.',
        });
      }

      seen.add(option.id);
      picked.push({
        group_id: group.id,
        option_id: option.id,
        group_name: group.name,
        name: option.name,
        price_delta: option.price_delta,
      });
    }

    for (const group of item.modifier_groups) {
      const count = picked.filter((p) => p.group_id === group.id).length;
      const min = Math.max(group.min_select, group.is_required ? 1 : 0);

      if (count < min || (group.max_select > 0 && count > group.max_select)) {
        throw new UnprocessableEntityException({
          code: 'POS_MODIFIER_COUNT',
          message: `Group "${group.name}" needs between ${min} and ${group.max_select || 'any'} options.`,
        });
      }
    }

    return picked;
  }
}
