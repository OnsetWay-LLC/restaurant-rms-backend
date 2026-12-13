import {
  BadRequestException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';

import { assertBranchInScope } from '../../auth/authorization/data-scope';
import type { DataScope } from '../../auth/authorization/data-scope';

import { DatabaseService } from '../../database/database.service';

import { MenuConfigRepository } from './menu-config.repository';
import type { MenuBranchRow, PricedKind } from './menu-config.repository';
import { SALES_CHANNELS } from './menu-config.types';
import type {
  BranchPriceList,
  EffectivePrice,
  ItemPrices,
  ItemTaxGroups,
  SalesChannel,
} from './menu-config.types';
import { TaxGroupLookupService } from '../tax/tax-group-lookup.service';

import { assertItemChannel } from './menu-extras.helpers';
import { MenuLocaleService } from './menu-locale.service';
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
 * Frontend issue 2.9 — a branch sells only on its enabled channels.
 */
export function assertChannelEnabled(
  branch: Pick<MenuBranchRow, 'sales_channels'>,
  channel: SalesChannel,
): void {
  if (!(branch.sales_channels ?? []).includes(channel)) {
    throw new UnprocessableEntityException({
      code: 'CHANNEL_NOT_ENABLED',
      message: 'This sales channel is not enabled for the branch.',
      channel,
      sales_channels: branch.sales_channels ?? [],
    });
  }
}

export interface PricedRow {
  id: string;
  base_price: string;
  is_open_price?: boolean;
  min_amount?: string | null;
  max_amount?: string | null;
}

/*
 * FR-MNU-006 / 007 / 015 — channel prices, branch × channel price
 * overrides and tax groups per channel.
 * BR-MNU-08 + 0.2 (2026-10-20), in the branch currency:
 *   branch × channel override (entered in the branch currency)
 *   > branch in the restaurant currency: channel price > base price
 *   > branch in another currency: the item's price in that currency
 *   > none: `missing` (not sold in that branch).
 * Promotions come later with PRM.
 */
@Injectable()
export class MenuPricingService {
  constructor(
    private readonly repository: MenuConfigRepository,
    private readonly menuRepository: MenuRepository,
    private readonly taxGroupLookup: TaxGroupLookupService,
    private readonly locale: MenuLocaleService,
    private readonly databaseService: DatabaseService,
  ) {}

  /*
   * A7: every channel / branch price change is written to a history table
   * (never fails the change itself).
   */
  private async logPrice(input: {
    itemId: string;
    channel: string;
    branchId: string | null;
    source: 'channel' | 'branch';
    oldPrice: string | null;
    newPrice: string | null;
    userId: string | null;
  }): Promise<void> {
    try {
      const db = this.databaseService.getConnection();
      let currency: string | null = (await this.locale.settings())
        .base_currency;

      if (input.branchId) {
        const branch = await db('branches')
          .withSchema('app')
          .where({ id: input.branchId })
          .select<{ currency_code: string | null }[]>('currency_code')
          .first();

        currency = branch?.currency_code ?? currency;
      }

      await db('mnu_price_history').withSchema('app').insert({
        item_id: input.itemId,
        channel: input.channel,
        branch_id: input.branchId,
        source: input.source,
        currency_code: currency,
        old_price: input.oldPrice,
        new_price: input.newPrice,
        changed_by: input.userId,
      });
    } catch {
      /* history is best-effort */
    }
  }

  async priceHistory(
    itemId: string,
    q: {
      branch_id?: string;
      channel?: string;
      from?: string;
      to?: string;
      page?: number;
      limit?: number;
    },
    entity: 'item' | 'combo' = 'item',
  ) {
    if (entity === 'item') await this.loadItem(itemId);

    for (const value of [q.from, q.to]) {
      if (value !== undefined && Number.isNaN(Date.parse(value))) {
        throw new BadRequestException({
          code: 'VALIDATION_FAILED',
          message: 'from and to must be valid dates.',
        });
      }
    }

    if (q.channel !== undefined) assertChannel(q.channel);

    const page = q.page && q.page > 0 ? q.page : 1;
    const limit = q.limit && q.limit > 0 ? Math.min(q.limit, 200) : 20;
    const build = () => {
      const query = this.databaseService
        .getConnection()('mnu_price_history as h')
        .withSchema('app')
        .leftJoin('branches as b', 'b.id', 'h.branch_id')
        .leftJoin('sec_users as u', 'u.id', 'h.changed_by')
        .where('h.item_id', itemId)
        .where('h.entity_type', entity);

      if (q.branch_id) void query.where('h.branch_id', q.branch_id);
      if (q.channel) void query.where('h.channel', q.channel);
      if (q.from) void query.where('h.changed_at', '>=', q.from);
      if (q.to) void query.where('h.changed_at', '<=', q.to);

      return query;
    };
    const rows = await build()
      .select(
        'h.channel',
        'h.branch_id',
        'b.name as branch_name',
        'h.currency_code',
        'h.old_price',
        'h.new_price',
        'h.source',
        'h.changed_by',
        'u.full_name as changed_by_name',
        'h.changed_at',
      )
      .orderBy('h.changed_at', 'desc')
      .limit(limit)
      .offset((page - 1) * limit);
    const total = await build()
      .count<{ count: string }[]>({ count: '*' })
      .first();

    return {
      items: rows.map((r: Record<string, unknown>) => ({
        channel: r.channel,
        branch_id: r.branch_id ?? null,
        branch_name: r.branch_name ?? null,
        currency_code: r.currency_code,
        old_price: r.old_price,
        new_price: r.new_price,
        source: r.source,
        changed_by: r.changed_by
          ? { id: r.changed_by, name: r.changed_by_name ?? null }
          : null,
        changed_at: r.changed_at,
      })),
      total: Number(total?.count ?? 0),
      page,
      limit,
    };
  }

  async prices(itemId: string): Promise<ItemPrices> {
    const item = await this.loadItem(itemId);
    const channels = await this.repository.listChannelPrices([itemId]);
    const settings = await this.locale.settings();
    const currencyPrices = await this.repository.currencyPriceMap(itemId);

    return {
      item_id: item.id,
      is_open_price: item.is_open_price,
      base_price: item.base_price,
      base_currency: settings.base_currency,
      currency_prices: currencyPrices,
      missing_currencies: item.is_open_price
        ? []
        : settings.extra_currencies.filter((code) => !currencyPrices[code]),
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

    const before = (await this.prices(itemId)).channels.find(
      (row) => row.channel === channel,
    );

    await this.repository.upsertChannelPrice(
      itemId,
      channel,
      new Decimal(price).toFixed(4),
      actorUserId,
    );
    await this.logPrice({
      itemId,
      channel,
      branchId: null,
      source: 'channel',
      oldPrice: before?.price ?? null,
      newPrice: new Decimal(price).toFixed(4),
      userId: actorUserId,
    });

    return this.prices(itemId);
  }

  async removeChannelPrice(
    itemId: string,
    channelParam: string,
  ): Promise<ItemPrices> {
    const channel = assertChannel(channelParam);

    await this.loadItem(itemId);

    const before = (await this.prices(itemId)).channels.find(
      (row) => row.channel === channel,
    );

    if ((await this.repository.deleteChannelPrice(itemId, channel)) === 0) {
      throw new NotFoundException({
        code: 'PRICE_NOT_FOUND',
        message: 'The item has no price for this channel.',
      });
    }

    await this.logPrice({
      itemId,
      channel,
      branchId: null,
      source: 'channel',
      oldPrice: before?.price ?? null,
      newPrice: null,
      userId: null,
    });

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

    const before = (await this.prices(itemId)).branch_overrides.find(
      (row) => row.branch_id === branchId && row.channel === channel,
    );

    await this.repository.upsertBranchPrice(
      itemId,
      branchId,
      channel,
      new Decimal(price).toFixed(4),
      actorUserId,
    );
    await this.logPrice({
      itemId,
      channel,
      branchId,
      source: 'branch',
      oldPrice: before?.price ?? null,
      newPrice: new Decimal(price).toFixed(4),
      userId: actorUserId,
    });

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

    const before = (await this.prices(itemId)).branch_overrides.find(
      (row) => row.branch_id === branchId && row.channel === channel,
    );

    if (
      (await this.repository.deleteBranchPrice(itemId, branchId, channel)) === 0
    ) {
      throw new NotFoundException({
        code: 'PRICE_NOT_FOUND',
        message: 'The branch has no price override for this channel.',
      });
    }

    await this.logPrice({
      itemId,
      channel,
      branchId,
      source: 'branch',
      oldPrice: before?.price ?? null,
      newPrice: null,
      userId: null,
    });

    return this.prices(itemId);
  }

  /* B18: the price of a combo in a branch on a channel */
  async comboEffectivePrice(
    combo: { id: string; base_price: string },
    branchId: string,
    channelParam: string,
  ): Promise<EffectivePrice> {
    const channel = assertChannel(channelParam);
    const branch = await this.repository.findBranch(branchId);

    if (!branch) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch was not found.',
      });
    }

    assertChannelEnabled(branch, channel);

    const [result] = await this.resolvePrices(
      [{ id: combo.id, base_price: combo.base_price }],
      branch,
      channel,
      'combo',
    );

    return result;
  }

  async effectivePrice(
    itemId: string,
    branchId: string,
    channelParam: string,
  ): Promise<EffectivePrice> {
    const channel = assertChannel(channelParam);
    const item = await this.loadItem(itemId);
    const branch = await this.repository.findBranch(branchId);

    if (!branch) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch was not found.',
      });
    }

    assertChannelEnabled(branch, channel);
    assertItemChannel(item, channel);

    const [result] = await this.resolvePrices([item], branch, channel);

    return result;
  }

  /*
   * Batch price resolution (also used by the branch menu, for items and
   * combos).
   */
  async resolvePrices(
    items: PricedRow[],
    branch: Pick<MenuBranchRow, 'id' | 'currency_code'>,
    channel: SalesChannel,
    kind: PricedKind = 'item',
  ): Promise<EffectivePrice[]> {
    const ids = items.map((item) => item.id);
    const settings = await this.locale.settings();
    const currency = (
      branch.currency_code ?? settings.base_currency
    ).toUpperCase();
    const isBase = currency === settings.base_currency;
    const channelPrices = isBase
      ? (await this.repository.listChannelPrices(ids, kind)).filter(
          (row) => row.channel === channel,
        )
      : [];
    const currencyPrices = isBase
      ? []
      : (await this.repository.listCurrencyPrices(ids, kind)).filter(
          (row) => row.currency_code === currency,
        );
    const branchPrices = (
      await this.repository.listBranchPrices(ids, branch.id, kind)
    ).filter((row) => row.channel === channel);

    return items.map((item) => {
      const base: Omit<EffectivePrice, 'price' | 'source'> = {
        item_id: item.id,
        branch_id: branch.id,
        channel,
        currency_code: currency,
        is_open_price: item.is_open_price ?? false,
        min_amount: item.min_amount ?? null,
        max_amount: item.max_amount ?? null,
      };

      if (item.is_open_price)
        return { ...base, price: null, source: 'open_price' };

      const override = branchPrices.find((row) => row.item_id === item.id);
      if (override)
        return { ...base, price: override.price, source: 'branch_override' };

      if (!isBase) {
        const own = currencyPrices.find((row) => row.item_id === item.id);

        return own
          ? { ...base, price: own.price, source: 'currency' }
          : { ...base, price: null, source: 'missing' };
      }

      const own = channelPrices.find((row) => row.item_id === item.id);
      if (own) return { ...base, price: own.price, source: 'channel' };

      return { ...base, price: item.base_price, source: 'base' };
    });
  }

  /*
   * 2.13 — the price page of a branch: every item it sells (active and
   * inactive), per channel, in one request.
   */
  async branchPrices(
    branchId: string,
    scope: DataScope,
  ): Promise<BranchPriceList> {
    assertBranchInScope(scope, branchId);

    const branch = await this.repository.findBranch(branchId);

    if (!branch) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch was not found.',
      });
    }

    const settings = await this.locale.settings();
    const items = await this.menuRepository.listItemsForBranch(branchId);
    const ids = items.map((item) => item.id);
    const channelRows = await this.repository.listChannelPrices(ids);
    const branchRows = await this.repository.listBranchPrices(ids, branchId);
    const currency = (
      branch.currency_code ?? settings.base_currency
    ).toUpperCase();
    const currencyRows =
      currency === settings.base_currency
        ? []
        : (await this.repository.listCurrencyPrices(ids)).filter(
            (row) => row.currency_code === currency,
          );
    const resolved = new Map<string, EffectivePrice[]>();

    for (const channel of SALES_CHANNELS) {
      resolved.set(channel, await this.resolvePrices(items, branch, channel));
    }

    return {
      branch_id: branchId,
      currency_code: currency,
      base_currency: settings.base_currency,
      items: items.map((item) => ({
        item_id: item.id,
        item_name: item.name,
        item_names: item.names,
        category_id: item.category_id,
        status: item.status,
        is_open_price: item.is_open_price,
        base_price: item.base_price,
        currency_price:
          currencyRows.find((row) => row.item_id === item.id)?.price ?? null,
        channels: SALES_CHANNELS.map((channel) => {
          const effective = resolved
            .get(channel)
            ?.find((row) => row.item_id === item.id);

          return {
            channel,
            enabled: (branch.sales_channels ?? []).includes(channel),
            channel_price:
              channelRows.find(
                (row) => row.item_id === item.id && row.channel === channel,
              )?.price ?? null,
            branch_price:
              branchRows.find(
                (row) => row.item_id === item.id && row.channel === channel,
              )?.price ?? null,
            effective_price: effective?.price ?? null,
            source: effective?.source ?? 'missing',
          };
        }),
      })),
    };
  }

  /*
   * Used by recipe costing (costs are kept in the restaurant currency).
   */
  async currencyContext(branchId: string | null): Promise<{
    base_currency: string;
    branch: MenuBranchRow | null;
  }> {
    const settings = await this.locale.settings();

    return {
      base_currency: settings.base_currency,
      branch: branchId
        ? ((await this.repository.findBranch(branchId)) ?? null)
        : null,
    };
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
