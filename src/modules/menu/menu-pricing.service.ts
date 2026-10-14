import {
  BadRequestException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';

import { assertBranchInScope } from '../../auth/authorization/data-scope';
import type { DataScope } from '../../auth/authorization/data-scope';

import { MenuConfigRepository } from './menu-config.repository';
import { SALES_CHANNELS } from './menu-config.types';
import type {
  EffectivePrice,
  ItemPrices,
  ItemTaxGroups,
  SalesChannel,
} from './menu-config.types';
import { TaxGroupLookupService } from '../tax/tax-group-lookup.service';

import { categoryTaxGroup } from './menu-tax.helpers';
import { MenuRepository } from './menu.repository';
import type { MenuItem } from './menu.types';

export function assertChannel(value: string): SalesChannel {
  if (!(SALES_CHANNELS as readonly string[]).includes(value)) {
    throw new BadRequestException({
      code: 'INVALID_CHANNEL',
      message: `channel must be one of: ${SALES_CHANNELS.join(', ')}.`,
    });
  }

  return value as SalesChannel;
}

/*
 * FR-MNU-006 / 007 / 015 — channel prices, branch × channel price
 * overrides and tax groups per channel.
 * BR-MNU-08: branch × channel override > channel price > base price
 * (promotions come later with PRM).
 */
@Injectable()
export class MenuPricingService {
  constructor(
    private readonly repository: MenuConfigRepository,
    private readonly menuRepository: MenuRepository,
    private readonly taxGroupLookup: TaxGroupLookupService,
  ) {}

  async prices(itemId: string): Promise<ItemPrices> {
    const item = await this.loadItem(itemId);
    const channels = await this.repository.listChannelPrices([itemId]);

    return {
      item_id: item.id,
      is_open_price: item.is_open_price,
      base_price: item.base_price,
      channels: SALES_CHANNELS.map((channel) => {
        const own =
          channels.find((row) => row.channel === channel)?.price ?? null;

        return { channel, price: own, effective_price: own ?? item.base_price };
      }),
      branch_overrides: await this.repository.listBranchPrices([itemId]),
    };
  }

  async setChannelPrice(
    itemId: string,
    channelParam: string,
    price: number,
    actorUserId: string,
  ): Promise<ItemPrices> {
    const channel = assertChannel(channelParam);
    const item = await this.loadItem(itemId);

    this.assertFixedPrice(item);
    await this.repository.upsertChannelPrice(
      itemId,
      channel,
      new Decimal(price).toFixed(4),
      actorUserId,
    );

    return this.prices(itemId);
  }

  async removeChannelPrice(
    itemId: string,
    channelParam: string,
  ): Promise<ItemPrices> {
    const channel = assertChannel(channelParam);

    await this.loadItem(itemId);

    if ((await this.repository.deleteChannelPrice(itemId, channel)) === 0) {
      throw new NotFoundException({
        code: 'PRICE_NOT_FOUND',
        message: 'The item has no price for this channel.',
      });
    }

    return this.prices(itemId);
  }

  /*
   * FR-MNU-007 — a branch manager overrides the price for his branch
   * only (one row per item × branch × channel; PUT replaces it).
   */
  async setBranchPrice(
    itemId: string,
    branchId: string,
    channelParam: string,
    price: number,
    actorUserId: string,
    scope: DataScope,
  ): Promise<ItemPrices> {
    const channel = assertChannel(channelParam);
    const item = await this.loadItem(itemId);

    assertBranchInScope(scope, branchId);
    this.assertFixedPrice(item);
    await this.assertBranch(item, branchId);
    await this.repository.upsertBranchPrice(
      itemId,
      branchId,
      channel,
      new Decimal(price).toFixed(4),
      actorUserId,
    );

    return this.prices(itemId);
  }

  async removeBranchPrice(
    itemId: string,
    branchId: string,
    channelParam: string,
    scope: DataScope,
  ): Promise<ItemPrices> {
    const channel = assertChannel(channelParam);

    await this.loadItem(itemId);
    assertBranchInScope(scope, branchId);

    if (
      (await this.repository.deleteBranchPrice(itemId, branchId, channel)) === 0
    ) {
      throw new NotFoundException({
        code: 'PRICE_NOT_FOUND',
        message: 'The branch has no price override for this channel.',
      });
    }

    return this.prices(itemId);
  }

  async effectivePrice(
    itemId: string,
    branchId: string,
    channelParam: string,
  ): Promise<EffectivePrice> {
    const channel = assertChannel(channelParam);
    const item = await this.loadItem(itemId);
    const [result] = await this.resolvePrices([item], branchId, channel);

    return result;
  }

  /*
   * Batch price resolution (also used by the branch menu).
   */
  async resolvePrices(
    items: MenuItem[],
    branchId: string,
    channel: SalesChannel,
  ): Promise<EffectivePrice[]> {
    const ids = items.map((item) => item.id);
    const channelPrices = (await this.repository.listChannelPrices(ids)).filter(
      (row) => row.channel === channel,
    );
    const branchPrices = (
      await this.repository.listBranchPrices(ids, branchId)
    ).filter((row) => row.channel === channel);

    return items.map((item) => {
      const base: Omit<EffectivePrice, 'price' | 'source'> = {
        item_id: item.id,
        branch_id: branchId,
        channel,
        is_open_price: item.is_open_price,
        min_amount: item.min_amount,
        max_amount: item.max_amount,
      };

      if (item.is_open_price)
        return { ...base, price: null, source: 'open_price' };

      const override = branchPrices.find((row) => row.item_id === item.id);
      if (override)
        return { ...base, price: override.price, source: 'branch_override' };

      const own = channelPrices.find((row) => row.item_id === item.id);
      if (own) return { ...base, price: own.price, source: 'channel' };

      return { ...base, price: item.base_price, source: 'base' };
    });
  }

  /* ------------------------------ tax groups ---------------------- */

  async taxGroups(itemId: string): Promise<ItemTaxGroups> {
    const item = await this.loadItem(itemId);
    const rows = await this.repository.listTaxGroups([itemId]);
    const categoryCode = categoryTaxGroup(
      await this.menuRepository.listCategories(true),
      item.category_id,
    );
    const fallback = item.default_tax_group_code ?? categoryCode;

    return {
      item_id: item.id,
      default_tax_group_code: item.default_tax_group_code,
      category_tax_group_code: categoryCode,
      channels: SALES_CHANNELS.map((channel) => {
        const own =
          rows.find((row) => row.channel === channel)?.tax_group_code ?? null;

        return {
          channel,
          tax_group_code: own,
          effective_tax_group_code: own ?? fallback,
        };
      }),
    };
  }

  async setTaxGroup(
    itemId: string,
    channelParam: string,
    code: string,
    actorUserId: string,
  ): Promise<ItemTaxGroups> {
    const channel = assertChannel(channelParam);

    await this.loadItem(itemId);

    const checked = await this.taxGroupLookup.normalize(code);

    if (!checked) {
      throw new UnprocessableEntityException({
        code: 'TAX_GROUP_REQUIRED',
        message: 'tax_group_code is required; use DELETE to remove it.',
      });
    }

    await this.repository.upsertTaxGroup(itemId, channel, checked, actorUserId);

    return this.taxGroups(itemId);
  }

  async removeTaxGroup(
    itemId: string,
    channelParam: string,
  ): Promise<ItemTaxGroups> {
    const channel = assertChannel(channelParam);

    await this.loadItem(itemId);

    if ((await this.repository.deleteTaxGroup(itemId, channel)) === 0) {
      throw new NotFoundException({
        code: 'TAX_GROUP_NOT_FOUND',
        message: 'The item has no tax group for this channel.',
      });
    }

    return this.taxGroups(itemId);
  }

  /* ------------------------------ helpers ------------------------- */

  private assertFixedPrice(item: MenuItem): void {
    if (item.is_open_price) {
      throw new UnprocessableEntityException({
        code: 'OPEN_PRICE_ITEM',
        message: 'An open price item has no channel or branch prices.',
      });
    }
  }

  private async assertBranch(item: MenuItem, branchId: string): Promise<void> {
    if (!(await this.repository.findBranch(branchId))) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch was not found.',
      });
    }

    if (item.branch_id && item.branch_id !== branchId) {
      throw new UnprocessableEntityException({
        code: 'ITEM_NOT_IN_BRANCH',
        message: 'The item belongs to another branch.',
      });
    }
  }

  private async loadItem(id: string): Promise<MenuItem> {
    const item = await this.menuRepository.findItem(
      this.menuRepository.knex,
      id,
    );

    if (!item) {
      throw new NotFoundException({
        code: 'ITEM_NOT_FOUND',
        message: 'Menu item was not found.',
      });
    }

    return item;
  }
}
