import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';

import { isBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';

import { fetchRestaurantToday } from '../../inventory/batches/batch-status';
import { MenuLocaleService } from '../../menu/menu-locale.service';
import { MenuPricingService } from '../../menu/menu-pricing.service';

import { findBranches } from '../delivery.db';
import { isUniqueViolation, money, roundToStep } from '../delivery.helpers';

import {
  CreatePriceListDto,
  ListPriceListItemsQueryDto,
  ListPriceListsQueryDto,
  OverridePriceDto,
  PublishPriceListDto,
  UpdatePriceListDto,
} from './dto/price-list.dto';
import { PriceListsRepository } from './price-lists.repository';
import type { SellableRow } from './price-lists.repository';
import type {
  GenerateResult,
  GenerateSummary,
  PriceList,
  PriceListItemPage,
  PriceListItemRow,
  PriceListItemView,
  PriceListView,
} from './price-lists.types';

/* a branch id that matches no branch price override (head-office list) */
const NO_BRANCH = '00000000-0000-0000-0000-000000000000';

/*
 * FR-DLV-012 — platform price lists: generated from the delivery-channel
 * price (BR-MNU-08) + markup, rounded; overrides kept; published as a
 * new version (the previous one is archived).
 */
@Injectable()
export class PriceListsService {
  constructor(
    private readonly repository: PriceListsRepository,
    private readonly pricing: MenuPricingService,
    private readonly locale: MenuLocaleService,
  ) {}

  async list(
    providerId: string,
    query: ListPriceListsQueryDto,
    scope: DataScope,
  ): Promise<PriceListView[]> {
    const provider = await this.loadProvider(providerId);

    return this.views(
      await this.repository.list(providerId, { ...query, scope }),
      provider.name,
    );
  }

  async get(id: string, scope: DataScope): Promise<PriceListView> {
    const list = await this.load(id, scope);

    return this.view(list);
  }

  async create(
    providerId: string,
    dto: CreatePriceListDto,
    actorUserId: string,
  ): Promise<PriceListView> {
    const provider = await this.loadProvider(providerId);

    if (provider.archived_at) throw this.providerArchived();

    const branchId = dto.branch_id ?? null;
    const currency = await this.currency(
      providerId,
      branchId,
      dto.currency_code,
    );
    const settings = this.markup(
      dto.markup_mode,
      dto.markup_percent,
      dto.markup_amount,
    );

    try {
      const id = await this.repository.knex.transaction(async (trx) => {
        await this.repository.lockProvider(trx, providerId);

        return this.repository.insert(trx, {
          provider_id: providerId,
          branch_id: branchId,
          name: dto.name.trim(),
          ...settings,
          rounding_step:
            dto.rounding_step === undefined || dto.rounding_step === null
              ? null
              : money(dto.rounding_step),
          currency_code: currency,
          status: 'draft',
          version_no: await this.repository.nextVersion(
            trx,
            providerId,
            branchId,
          ),
          effective_from:
            dto.effective_from?.slice(0, 10) ??
            (await fetchRestaurantToday(this.repository.knex)),
          created_by: actorUserId,
        });
      });

      return this.view(
        (await this.repository.find(this.repository.knex, id)) as PriceList,
      );
    } catch (error) {
      if (isUniqueViolation(error, 'uq_dlv_price_lists_draft'))
        throw this.draftExists();

      throw error;
    }
  }

  async update(
    id: string,
    dto: UpdatePriceListDto,
    actorUserId: string,
  ): Promise<PriceListView> {
    const list = await this.loadDraft(id);
    const data: Record<string, unknown> = { updated_by: actorUserId };

    if (dto.name !== undefined) data.name = dto.name.trim();
    if (
      dto.markup_mode !== undefined ||
      dto.markup_percent !== undefined ||
      dto.markup_amount !== undefined
    ) {
      Object.assign(
        data,
        this.markup(
          dto.markup_mode ?? list.markup_mode,
          dto.markup_percent ?? Number(list.markup_percent),
          dto.markup_amount ?? Number(list.markup_amount),
        ),
      );
    }
    if (dto.rounding_step !== undefined)
      data.rounding_step =
        dto.rounding_step === null ? null : money(dto.rounding_step);
    if (dto.effective_from !== undefined)
      data.effective_from = dto.effective_from.slice(0, 10);

    await this.repository.update(this.repository.knex, id, data);

    return this.view(
      (await this.repository.find(this.repository.knex, id)) as PriceList,
    );
  }

  async remove(id: string): Promise<{ deleted: true }> {
    await this.loadDraft(id);
    await this.repository.remove(this.repository.knex, id);

    return { deleted: true };
  }

  /*
   * (Re)builds the lines of a draft from the current menu; overrides of
   * things still sold are kept.
   */
  async generate(id: string, actorUserId: string): Promise<GenerateResult> {
    const list = await this.loadDraft(id);
    const settings = await this.locale.settings();
    const isBase = list.currency_code === settings.base_currency;
    const branch = {
      id: list.branch_id ?? NO_BRANCH,
      currency_code: list.currency_code,
    };
    const items = await this.repository.sellable('mnu_items', list.branch_id);
    const combos = await this.repository.sellable('mnu_combos', list.branch_id);
    const openPrice = items.filter((item) => item.is_open_price);
    const fixedItems = items.filter((item) => !item.is_open_price);
    const missing: GenerateSummary['missing_price'] = [];
    const lines: Record<string, unknown>[] = [];
    const existing = await this.repository.rows(this.repository.knex, id);
    const overrides = new Map(
      existing
        .filter((row) => row.is_override)
        .map((row) => [this.key(row), row.price]),
    );
    let kept = 0;

    const push = (
      kind: 'item' | 'combo' | 'modifier',
      rows: SellableRow[] | { id: string; name: string; price: string }[],
      prices: Map<string, string | null>,
    ) => {
      for (const row of rows) {
        const basePrice = prices.get(row.id) ?? null;

        if (basePrice === null) {
          missing.push({ kind, id: row.id, name: row.name });
          continue;
        }

        const key = `${kind}:${row.id}`;
        const override = overrides.get(key);

        if (override !== undefined) kept += 1;

        lines.push({
          price_list_id: id,
          menu_item_id: kind === 'item' ? row.id : null,
          combo_id: kind === 'combo' ? row.id : null,
          modifier_option_id: kind === 'modifier' ? row.id : null,
          base_price: money(basePrice),
          price: override ?? this.apply(list, basePrice, kind),
          is_override: override !== undefined,
          updated_by: actorUserId,
        });
      }
    };

    const resolved = async (rows: SellableRow[], kind: 'item' | 'combo') =>
      new Map(
        (await this.pricing.resolvePrices(rows, branch, 'delivery', kind)).map(
          (price) => [price.item_id, price.price],
        ),
      );

    push('item', fixedItems, await resolved(fixedItems, 'item'));
    push('combo', combos, await resolved(combos, 'combo'));

    const options = isBase
      ? await this.repository.options(
          fixedItems.map((item) => item.id),
          list.branch_id,
        )
      : [];

    push(
      'modifier',
      options.map((option) => ({
        id: option.id,
        name: option.name,
        price: option.price_delta,
      })),
      new Map(options.map((option) => [option.id, option.price_delta])),
    );

    /*
     * Lines of things no longer sold stay, flagged as orphaned, until
     * someone removes them (or the item is sold again).
     */
    const generated = new Set(
      lines.map((line) =>
        line.menu_item_id
          ? `item:${line.menu_item_id as string}`
          : line.combo_id
            ? `combo:${line.combo_id as string}`
            : `modifier:${line.modifier_option_id as string}`,
      ),
    );
    const orphanIds = new Set(
      (
        await this.repository.pageRows(id, {
          orphaned: true,
          limit: 100000,
          offset: 0,
        })
      ).items.map((row) => row.id),
    );
    const orphans = existing.filter(
      (row) => orphanIds.has(row.id) && !generated.has(this.key(row)),
    );

    const fresh = [...lines];

    for (const row of orphans) {
      lines.push({
        price_list_id: id,
        menu_item_id: row.menu_item_id,
        combo_id: row.combo_id,
        modifier_option_id: row.modifier_option_id,
        base_price: row.base_price,
        price: row.price,
        is_override: row.is_override,
        updated_by: actorUserId,
      });
    }

    await this.repository.knex.transaction(async (trx) => {
      await this.repository.lock(trx, id);
      await this.repository.replaceRows(trx, id, lines);
      await this.repository.update(trx, id, {
        generated_at: trx.fn.now(),
        updated_by: actorUserId,
      });
    });

    return {
      price_list: await this.view(
        (await this.repository.find(this.repository.knex, id)) as PriceList,
      ),
      summary: {
        items: fresh.filter((line) => line.menu_item_id).length,
        combos: fresh.filter((line) => line.combo_id).length,
        modifiers: fresh.filter((line) => line.modifier_option_id).length,
        overrides_kept: kept,
        orphaned: orphans.length,
        open_price_skipped: openPrice.length,
        missing_price: missing,
        modifiers_skipped_currency: !isBase,
      },
    };
  }

  async items(
    id: string,
    query: ListPriceListItemsQueryDto,
    scope: DataScope,
  ): Promise<PriceListItemPage> {
    await this.load(id, scope);

    const page = query.page ?? 1;
    const limit = query.limit ?? 100;
    const result = await this.repository.pageRows(id, {
      kind: query.kind,
      overridden:
        query.overridden === undefined
          ? undefined
          : query.overridden === 'true',
      orphaned:
        query.orphaned === undefined ? undefined : query.orphaned === 'true',
      below_base:
        query.below_base === undefined
          ? undefined
          : query.below_base === 'true',
      search: query.search?.trim() || undefined,
      limit,
      offset: (page - 1) * limit,
    });

    return { ...result, page, limit };
  }

  async override(
    id: string,
    rowId: string,
    dto: OverridePriceDto,
    actorUserId: string,
  ): Promise<PriceListItemView> {
    const list = await this.loadDraft(id);
    const row = await this.repository.findRow(this.repository.knex, id, rowId);

    if (!row) {
      throw new NotFoundException({
        code: 'DLV_PRICE_LIST_ITEM_NOT_FOUND',
        message: 'The line was not found in this price list.',
      });
    }

    if (dto.price !== null && dto.price < 0 && !row.modifier_option_id) {
      throw new UnprocessableEntityException({
        code: 'DLV_NEGATIVE_PRICE',
        message: 'Only a modifier option can have a negative price.',
      });
    }

    await this.repository.updateRow(this.repository.knex, rowId, {
      price:
        dto.price === null
          ? this.apply(
              list,
              row.base_price,
              row.modifier_option_id ? 'modifier' : 'item',
            )
          : money(dto.price),
      is_override: dto.price !== null,
      updated_by: actorUserId,
    });

    const { items } = await this.repository.pageRows(id, {
      id: rowId,
      limit: 1,
      offset: 0,
    });

    return items[0];
  }

  /*
   * Removes a line from a draft (e.g. an orphaned one).
   */
  async removeRow(id: string, rowId: string): Promise<{ deleted: true }> {
    await this.loadDraft(id);

    if (!(await this.repository.findRow(this.repository.knex, id, rowId))) {
      throw new NotFoundException({
        code: 'DLV_PRICE_LIST_ITEM_NOT_FOUND',
        message: 'The line was not found in this price list.',
      });
    }

    await this.repository.deleteRow(this.repository.knex, rowId);

    return { deleted: true };
  }

  /*
   * The draft becomes the published version; the previous published
   * version is archived. A past effective_from becomes today.
   */
  async publish(
    id: string,
    dto: PublishPriceListDto,
    actorUserId: string,
  ): Promise<PriceListView> {
    const list = await this.loadDraft(id);
    const provider = await this.loadProvider(list.provider_id);

    if (provider.archived_at) throw this.providerArchived();

    if (
      !list.generated_at ||
      (await this.repository.rows(this.repository.knex, id)).length === 0
    ) {
      throw new UnprocessableEntityException({
        code: 'DLV_PRICE_LIST_EMPTY',
        message: 'Generate the price list before publishing it.',
      });
    }

    const issue = (row: PriceListItemView) => ({
      id: row.id,
      kind: row.kind,
      name: row.name,
      base_price: row.base_price,
      price: row.price,
    });
    const orphaned = (
      await this.repository.pageRows(id, {
        orphaned: true,
        limit: 100000,
        offset: 0,
      })
    ).items;

    if (orphaned.length > 0) {
      throw new UnprocessableEntityException({
        code: 'DLV_PRICE_LIST_ORPHANED',
        message:
          'Some lines are no longer sold. Remove them or sell them again, then publish.',
        items: orphaned.map(issue),
      });
    }

    const below = (
      await this.repository.pageRows(id, {
        below_base: true,
        limit: 100000,
        offset: 0,
      })
    ).items;

    if (below.length > 0 && !dto.confirm_below_base) {
      throw new UnprocessableEntityException({
        code: 'DLV_PRICE_BELOW_BASE',
        message:
          'Some platform prices are below the restaurant price. Publish again with confirm_below_base = true if intended.',
        items: below.map(issue),
      });
    }

    const today = await fetchRestaurantToday(this.repository.knex);

    await this.repository.knex.transaction(async (trx) => {
      await this.repository.lockProvider(trx, list.provider_id);

      const current = await this.repository.findOther(
        trx,
        list.provider_id,
        list.branch_id,
        'published',
      );

      if (current) {
        await this.repository.update(trx, current.id, {
          status: 'archived',
          archived_at: trx.fn.now(),
          updated_by: actorUserId,
        });
      }

      await this.repository.update(trx, id, {
        status: 'published',
        published_at: trx.fn.now(),
        published_by: actorUserId,
        effective_from:
          list.effective_from < today ? today : list.effective_from,
        updated_by: actorUserId,
      });
    });

    return this.view(
      (await this.repository.find(this.repository.knex, id)) as PriceList,
    );
  }

  /*
   * A new draft copied from a published / archived version (settings,
   * lines and overrides).
   */
  async newVersion(id: string, actorUserId: string): Promise<PriceListView> {
    const source = await this.load(id);

    if (source.status === 'draft') {
      throw new ConflictException({
        code: 'DLV_PRICE_LIST_IS_DRAFT',
        message: 'This price list is already a draft.',
      });
    }

    const provider = await this.loadProvider(source.provider_id);

    if (provider.archived_at) throw this.providerArchived();

    try {
      const newId = await this.repository.knex.transaction(async (trx) => {
        await this.repository.lockProvider(trx, source.provider_id);

        const created = await this.repository.insert(trx, {
          provider_id: source.provider_id,
          branch_id: source.branch_id,
          name: source.name,
          markup_mode: source.markup_mode,
          markup_percent: source.markup_percent,
          markup_amount: source.markup_amount,
          rounding_step: source.rounding_step,
          currency_code: source.currency_code,
          status: 'draft',
          version_no: await this.repository.nextVersion(
            trx,
            source.provider_id,
            source.branch_id,
          ),
          effective_from: await fetchRestaurantToday(this.repository.knex),
          generated_at: source.generated_at,
          created_by: actorUserId,
        });
        const rows = await this.repository.rows(trx, id);

        await this.repository.replaceRows(
          trx,
          created,
          rows.map(({ id: _id, ...row }) => {
            void _id;

            return { ...row, price_list_id: created, updated_by: actorUserId };
          }),
        );

        return created;
      });

      return this.view(
        (await this.repository.find(this.repository.knex, newId)) as PriceList,
      );
    } catch (error) {
      if (isUniqueViolation(error, 'uq_dlv_price_lists_draft'))
        throw this.draftExists();

      throw error;
    }
  }

  /* ------------------------------ helpers --------------------------- */

  private key(row: PriceListItemRow): string {
    if (row.menu_item_id) return `item:${row.menu_item_id}`;
    if (row.combo_id) return `combo:${row.combo_id}`;

    return `modifier:${row.modifier_option_id}`;
  }

  /*
   * percent: on items, combos and options; amount: items and combos
   * only (a fixed amount on every option would multiply). Never < 0.
   */
  private apply(
    list: Pick<
      PriceList,
      'markup_mode' | 'markup_percent' | 'markup_amount' | 'rounding_step'
    >,
    basePrice: string,
    kind: 'item' | 'combo' | 'modifier',
  ): string {
    const base = new Decimal(basePrice);
    let price = base;

    if (list.markup_mode === 'percent')
      price = base.mul(new Decimal(100).plus(list.markup_percent)).div(100);
    else if (list.markup_mode === 'amount' && kind !== 'modifier')
      price = base.plus(list.markup_amount);

    const rounded = roundToStep(price, list.rounding_step);

    /* an option may lower the price (negative delta); items never < 0 */
    return money(kind === 'modifier' ? rounded : Decimal.max(0, rounded));
  }

  private markup(
    mode: PriceList['markup_mode'],
    percent: number | undefined,
    amount: number | undefined,
  ): Record<string, unknown> {
    if (mode === 'percent' && percent === undefined) {
      throw new UnprocessableEntityException({
        code: 'DLV_MARKUP_REQUIRED',
        message: 'markup_percent is required.',
      });
    }

    if (mode === 'amount' && amount === undefined) {
      throw new UnprocessableEntityException({
        code: 'DLV_MARKUP_REQUIRED',
        message: 'markup_amount is required.',
      });
    }

    return {
      markup_mode: mode,
      markup_percent:
        mode === 'percent' ? new Decimal(percent as number).toFixed(4) : '0',
      markup_amount: mode === 'amount' ? money(amount as number) : '0',
    };
  }

  private async currency(
    providerId: string,
    branchId: string | null,
    requested: string | undefined,
  ): Promise<string> {
    const settings = await this.locale.settings();

    if (branchId) {
      const [branch] = await findBranches(this.repository.knex, [branchId]);

      if (!branch || branch.archived_at) {
        throw new NotFoundException({
          code: 'BRANCH_NOT_FOUND',
          message: 'Branch was not found.',
        });
      }

      if (!(await this.repository.providerHasBranch(providerId, branchId))) {
        throw new UnprocessableEntityException({
          code: 'DLV_PROVIDER_BRANCH_NOT_LINKED',
          message: 'The delivery company does not work with this branch.',
        });
      }

      const currency = (
        branch.currency_code ?? settings.base_currency
      ).toUpperCase();

      if (requested && requested !== currency) {
        throw new UnprocessableEntityException({
          code: 'DLV_CURRENCY_MISMATCH',
          message: `A branch list is in the branch currency (${currency}).`,
        });
      }

      return currency;
    }

    const currency = requested ?? settings.base_currency;

    if (!settings.currencies.includes(currency)) {
      throw new UnprocessableEntityException({
        code: 'CURRENCY_NOT_USED',
        message: `No branch uses ${currency}.`,
      });
    }

    return currency;
  }

  private async views(
    lists: PriceList[],
    providerName: string,
  ): Promise<PriceListView[]> {
    const counts = await this.repository.counts(lists.map((list) => list.id));
    const branches = new Map(
      (
        await findBranches(this.repository.knex, [
          ...new Set(
            lists.flatMap((list) => (list.branch_id ? [list.branch_id] : [])),
          ),
        ])
      ).map((branch) => [branch.id, branch.name]),
    );

    return lists.map((list) => ({
      ...list,
      provider_name: providerName,
      branch_name: list.branch_id
        ? (branches.get(list.branch_id) ?? null)
        : null,
      counts: counts.get(list.id) ?? {
        items: 0,
        combos: 0,
        modifiers: 0,
        overrides: 0,
      },
    }));
  }

  private async view(list: PriceList): Promise<PriceListView> {
    const provider = await this.loadProvider(list.provider_id);
    const [view] = await this.views([list], provider.name);

    return view;
  }

  private async load(id: string, scope?: DataScope): Promise<PriceList> {
    const list = await this.repository.find(this.repository.knex, id);

    if (
      !list ||
      (scope &&
        list.branch_id !== null &&
        !isBranchInScope(scope, list.branch_id))
    ) {
      throw new NotFoundException({
        code: 'DLV_PRICE_LIST_NOT_FOUND',
        message: 'Price list was not found.',
      });
    }

    return list;
  }

  private async loadDraft(id: string): Promise<PriceList> {
    const list = await this.load(id);

    if (list.status !== 'draft') {
      throw new ConflictException({
        code: 'DLV_PRICE_LIST_NOT_DRAFT',
        message: 'Only a draft can be changed. Create a new version.',
      });
    }

    return list;
  }

  private async loadProvider(
    id: string,
  ): Promise<{ id: string; name: string; archived_at: Date | null }> {
    const provider = await this.repository.provider(id);

    if (!provider) {
      throw new NotFoundException({
        code: 'DLV_PROVIDER_NOT_FOUND',
        message: 'Delivery company was not found.',
      });
    }

    return provider;
  }

  private providerArchived(): ConflictException {
    return new ConflictException({
      code: 'DLV_PROVIDER_ARCHIVED',
      message: 'The delivery company is archived.',
    });
  }

  private draftExists(): ConflictException {
    return new ConflictException({
      code: 'DLV_DRAFT_EXISTS',
      message: 'There is already a draft for this company and branch.',
    });
  }
}
