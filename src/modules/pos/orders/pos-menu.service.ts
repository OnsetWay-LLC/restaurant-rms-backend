import { Injectable, UnprocessableEntityException } from '@nestjs/common';

import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { MenuBranchService } from '../../menu/menu-branch.service';
import type {
  BranchMenu,
  BranchMenuCategory,
  BranchMenuItem,
} from '../../menu/menu-combos.types';
import type { SalesChannel } from '../../menu/menu-config.types';

/* the caller already checked the branch scope */
const OPEN_SCOPE: DataScope = {
  all_branches: true,
  branch_ids: [],
  excluded_branch_ids: [],
};

const TTL_MS = 10_000;
const APP = 'app';

function collect(
  categories: BranchMenuCategory[],
  out: Map<string, BranchMenuItem>,
): void {
  for (const category of categories) {
    for (const item of category.items) out.set(item.id, item);

    collect(category.children, out);
  }
}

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
 * What the POS may sell right now: the branch menu of the channel (price,
 * tax group, availability, modifier groups), cached for a few seconds so an
 * order screen adding items does not rebuild the menu on every tap.
 */
@Injectable()
export class PosMenuService {
  private readonly cache = new Map<string, { at: number; menu: BranchMenu }>();

  constructor(
    private readonly menuBranch: MenuBranchService,
    private readonly databaseService: DatabaseService,
  ) {}

  /* B11: pos_branch_settings.qr_same_price (default true) */
  private async qrSamePrice(branchId: string): Promise<boolean> {
    const row = await this.databaseService
      .getConnection()('pos_branch_settings')
      .withSchema(APP)
      .where({ branch_id: branchId })
      .select<{ qr_same_price: boolean }[]>('qr_same_price')
      .first();

    return row?.qr_same_price ?? true;
  }

  /*
   * B11: a QR order sells at the dine-in price unless the item has a price
   * of its own for the qr_order channel.
   */
  private async withDineInPrices(
    branchId: string,
    menu: BranchMenu,
  ): Promise<BranchMenu> {
    let dine: BranchMenu;

    try {
      dine = await this.menu(branchId, 'dine_in');
    } catch {
      /* dine-in is not enabled in this branch: keep the QR prices */
      return menu;
    }

    const dineItems = new Map<string, BranchMenuItem>();
    const qrItems = new Map<string, BranchMenuItem>();

    collect(dine.categories, dineItems);
    collect(menu.categories, qrItems);

    for (const item of qrItems.values()) {
      const source = dineItems.get(item.id);

      if (item.price_source === 'channel' || !source) continue;

      item.price = source.price;
      item.min_amount = source.min_amount;
      item.max_amount = source.max_amount;
      item.price_source = source.price_source;
    }

    for (const combo of menu.combos) {
      const source = dine.combos.find((c) => c.id === combo.id);

      if (combo.price_source === 'channel' || !source) continue;

      combo.price = source.price;
      combo.price_source = source.price_source;
    }

    return menu;
  }

  async menu(branchId: string, channel: SalesChannel): Promise<BranchMenu> {
    const key = `${branchId}:${channel}`;
    const hit = this.cache.get(key);

    if (hit && Date.now() - hit.at < TTL_MS) return hit.menu;

    let menu = await this.menuBranch.build(branchId, channel, true, OPEN_SCOPE);

    if (channel === 'qr_order' && (await this.qrSamePrice(branchId))) {
      menu = await this.withDineInPrices(branchId, menu);
    }

    this.cache.set(key, { at: Date.now(), menu });

    return menu;
  }

  async item(
    branchId: string,
    channel: SalesChannel,
    itemId: string,
  ): Promise<{ item: BranchMenuItem; currency_code: string }> {
    const menu = await this.menu(branchId, channel);
    const item = walk(menu.categories, itemId);

    if (!item) {
      throw new UnprocessableEntityException({
        code: 'POS_ITEM_NOT_SOLD',
        message: 'This item is not on the menu of this branch and channel.',
      });
    }

    return { item, currency_code: menu.currency_code };
  }
}
