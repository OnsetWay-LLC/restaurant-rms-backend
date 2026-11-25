import { Injectable, NotFoundException } from '@nestjs/common';

import { MenuAvailabilityService } from './menu-availability.service';
import { MenuConfigRepository } from './menu-config.repository';
import { SALES_CHANNELS } from './menu-config.types';
import type {
  EffectivePrice,
  ItemAvailability,
  SalesChannel,
} from './menu-config.types';
import { loadTaxRateSnapshots } from '../tax/tax-rate-snapshot';
import { assertChannel, MenuPricingService } from './menu-pricing.service';
import { MenuRepository } from './menu.repository';
import type { ComboDetail } from './menu-combos.types';
import type { Allergen, MenuItemDetail, Translations } from './menu.types';

export interface ScanChannelInfo {
  channel: SalesChannel;
  price: string | null;
  price_source: EffectivePrice['source'];
  currency_code: string;
  tax_group_code: string | null;
  tax_treatment: string | null;
  tax_rate_percent: string | null;
}

/*
 * X4 (2026-11-11) — everything a menu barcode scan answers, in one block
 * (`scan`) added next to the existing `item` / `combo` detail.
 * With `branch_id` the prices, tax groups and the 86 / availability state
 * are resolved for that branch (and one channel when `channel` is given,
 * otherwise every channel the item and the branch sell on).
 */
export interface MenuScanInfo {
  kind: 'item' | 'combo';
  id: string;
  sku: string | null;
  name: string;
  names: Translations;
  description: string | null;
  descriptions: Translations;
  category: {
    id: string | null;
    name: string | null;
    names: Translations | null;
  };
  image_url: string | null;
  allergens: Allergen[];
  calories: number | null;
  status: string;
  base_price: string;
  is_open_price: boolean;
  default_tax_group_code: string | null;
  branch_id: string | null;
  branch_currency: string | null;
  channels: ScanChannelInfo[];
  /* null when no branch_id was sent */
  availability: ItemAvailability | null;
  is_86: boolean;
  modifier_group_count: number;
}

@Injectable()
export class MenuScanService {
  constructor(
    private readonly pricing: MenuPricingService,
    private readonly availability: MenuAvailabilityService,
    private readonly configRepository: MenuConfigRepository,
    private readonly menuRepository: MenuRepository,
  ) {}

  async forItem(
    item: MenuItemDetail,
    branchId?: string,
    channelParam?: string,
  ): Promise<MenuScanInfo> {
    const wanted = this.wantedChannels(item.channels, channelParam);
    const taxByChannel = new Map<string, string | null>();

    if (branchId) {
      const tax = await this.pricing.taxGroups(item.id);

      for (const row of tax.channels) {
        taxByChannel.set(row.channel, row.effective_tax_group_code);
      }
    }

    const resolved = await this.resolveBranch(
      {
        id: item.id,
        base_price: item.base_price,
        is_open_price: item.is_open_price,
        min_amount: item.min_amount,
        max_amount: item.max_amount,
        status: item.status,
        branch_id: item.branch_id,
        category_id: item.category_id,
      },
      'item',
      wanted,
      branchId,
      (channel) =>
        taxByChannel.get(channel) ?? item.default_tax_group_code ?? null,
    );

    return {
      kind: 'item',
      id: item.id,
      sku: item.sku,
      name: item.name,
      names: item.names,
      description: item.description,
      descriptions: item.descriptions,
      category: {
        id: item.category_id,
        name: item.category_name,
        names: item.category_names,
      },
      image_url: item.image_url,
      allergens: item.allergens,
      calories: item.calories,
      status: item.status,
      base_price: item.base_price,
      is_open_price: item.is_open_price,
      default_tax_group_code: item.default_tax_group_code,
      branch_id: branchId ?? null,
      branch_currency: resolved.currency,
      channels: resolved.channels,
      availability: resolved.availability,
      is_86: resolved.availability?.suspension !== null,
      modifier_group_count: item.modifier_groups.length,
    };
  }

  async forCombo(
    combo: ComboDetail,
    branchId?: string,
    channelParam?: string,
  ): Promise<MenuScanInfo> {
    const wanted = this.wantedChannels(combo.channels, channelParam);
    const resolved = await this.resolveBranch(
      {
        id: combo.id,
        base_price: combo.base_price,
        is_open_price: false,
        min_amount: null,
        max_amount: null,
        status: combo.status,
        branch_id: combo.branch_id,
        category_id: combo.category_id,
      },
      'combo',
      wanted,
      branchId,
      () => combo.default_tax_group_code,
    );
    const category = combo.category_id
      ? (await this.menuRepository.listCategories(true)).find(
          (row) => row.id === combo.category_id,
        )
      : undefined;

    return {
      kind: 'combo',
      id: combo.id,
      sku: combo.sku,
      name: combo.name,
      names: combo.names,
      description: combo.description,
      descriptions: combo.descriptions,
      category: {
        id: combo.category_id,
        name: category?.name ?? null,
        names: category?.names ?? null,
      },
      image_url: combo.image_url ?? null,
      allergens: combo.allergens,
      calories: combo.calories,
      status: combo.status,
      base_price: combo.base_price,
      is_open_price: false,
      default_tax_group_code: combo.default_tax_group_code,
      branch_id: branchId ?? null,
      branch_currency: resolved.currency,
      channels: resolved.channels,
      availability: resolved.availability,
      is_86: false,
      modifier_group_count: 0,
    };
  }

  private wantedChannels(
    sold: SalesChannel[] | null | undefined,
    channelParam?: string,
  ): SalesChannel[] {
    if (channelParam) return [assertChannel(channelParam)];

    const list = sold && sold.length > 0 ? sold : [...SALES_CHANNELS];

    return SALES_CHANNELS.filter((channel) => list.includes(channel));
  }

  private async resolveBranch(
    row: {
      id: string;
      base_price: string;
      is_open_price: boolean;
      min_amount: string | null;
      max_amount: string | null;
      status: string;
      branch_id: string | null;
      category_id: string | null;
    },
    kind: 'item' | 'combo',
    channels: SalesChannel[],
    branchId: string | undefined,
    taxOf: (channel: SalesChannel) => string | null,
  ): Promise<{
    currency: string | null;
    channels: ScanChannelInfo[];
    availability: ItemAvailability | null;
  }> {
    if (!branchId) {
      return { currency: null, channels: [], availability: null };
    }

    const branch = await this.configRepository.findBranch(branchId);

    if (!branch) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch was not found.',
      });
    }

    const enabled = channels.filter((channel) =>
      (branch.sales_channels ?? []).includes(channel),
    );
    const out: ScanChannelInfo[] = [];
    const taxSnapshots = await loadTaxRateSnapshots(
      this.configRepository.knex,
      enabled.map((channel) => taxOf(channel)),
      branchId,
    );

    for (const channel of enabled) {
      const [price] = await this.pricing.resolvePrices(
        [row],
        branch,
        channel,
        kind,
      );

      out.push({
        channel,
        price: price.price,
        price_source: price.source,
        currency_code: price.currency_code,
        tax_group_code: taxOf(channel),
        tax_treatment:
          taxSnapshots.get(taxOf(channel) ?? '')?.tax_treatment ?? null,
        tax_rate_percent:
          taxSnapshots.get(taxOf(channel) ?? '')?.rate_percent ?? null,
      });
    }

    const [availability] = await this.availability.resolve(
      [row],
      branchId,
      kind,
    );

    return { currency: branch.currency_code, channels: out, availability };
  }
}
