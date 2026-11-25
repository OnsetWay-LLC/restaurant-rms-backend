import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';
import type { BranchMenuItem } from '../menu/menu-combos.types';
import type { SalesChannel } from '../menu/menu-config.types';
import { PromotionsService } from '../promotions/promotions.service';
import type { CartLineInput } from '../promotions/promotions.service';

import { priceCombo } from './drc-combos';
import type { ComboSelection } from './drc-combos';
import { DrcCoverageService } from './drc-coverage.service';
import { DrcMenuService, findItem, walkItems } from './drc-menu.service';
import { DrcSettingsService } from './drc-settings.service';
import type {
  AddCartLineDto,
  UpdateCartDto,
  UpdateCartLineDto,
} from './dto/drc-public.dto';
import {
  APP,
  POS_TYPE_OF,
  errorMessage,
  money,
  qty,
  sha256,
} from './drc.constants';
import type { CustomerOrderType } from './drc.constants';
import type {
  AddressInput,
  AddressRow,
  BranchLite,
  BranchSettingsRow,
  CartLineRow,
  CartRow,
  DrcSessionContext,
  Quote,
  QuoteIssue,
  QuoteLine,
} from './drc.types';

type SelectedModifier = { group_id: string; option_id: string };

function sortedModifiers(modifiers: SelectedModifier[]): SelectedModifier[] {
  return [...modifiers].sort((a, b) =>
    `${a.group_id}${a.option_id}`.localeCompare(`${b.group_id}${b.option_id}`),
  );
}

/*
 * FR-DRC-004 / 005 - the public cart and the SERVER-SIDE price quote. The
 * client never sends a price: the quote is computed from the branch menu
 * (channel of the order type), the delivery zone and the promotion engine,
 * so checkout can re-run it and refuse a stale total.
 */
@Injectable()
export class DrcCartService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly menu: DrcMenuService,
    private readonly settings: DrcSettingsService,
    private readonly coverage: DrcCoverageService,
    private readonly promotions: PromotionsService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* ---------------- cart rows ---------------- */

  async openCart(
    session: DrcSessionContext,
    create = true,
  ): Promise<CartRow | null> {
    const existing = await this.db()('drc_carts')
      .withSchema(APP)
      .where({ session_id: session.id, status: 'open' })
      .select<CartRow[]>('*')
      .first();

    if (existing || !create) return existing ?? null;

    try {
      const [row] = await this.db()('drc_carts')
        .withSchema(APP)
        .insert({ session_id: session.id })
        .returning<CartRow[]>('*');

      return row;
    } catch {
      /* two requests created it at the same time */
      return (
        (await this.db()('drc_carts')
          .withSchema(APP)
          .where({ session_id: session.id, status: 'open' })
          .select<CartRow[]>('*')
          .first()) ?? null
      );
    }
  }

  async lines(cartId: string): Promise<CartLineRow[]> {
    return this.db()('drc_cart_lines')
      .withSchema(APP)
      .where({ cart_id: cartId })
      .orderBy('created_at', 'asc')
      .select<CartLineRow[]>('*');
  }

  async view(session: DrcSessionContext) {
    const cart = await this.openCart(session);

    return this.viewOf(cart as CartRow, session);
  }

  private async viewOf(cart: CartRow, session: DrcSessionContext) {
    return {
      id: cart.id,
      branch_code: cart.branch_id
        ? (await this.settings.branchById(cart.branch_id)).code
        : null,
      order_type: cart.order_type,
      address_id: cart.address_id,
      address: cart.address,
      scheduled_for: cart.scheduled_for,
      coupon_code: cart.coupon_code,
      notes: cart.notes,
      quote: await this.quote(cart, session),
    };
  }

  /* ---------------- cart edits ---------------- */

  async update(session: DrcSessionContext, dto: UpdateCartDto) {
    const cart = (await this.openCart(session)) as CartRow;
    const patch: Record<string, unknown> = { updated_at: new Date() };

    if (dto.branch_code !== undefined) {
      const { branch } = await this.settings.onlineBranchByCode(
        dto.branch_code,
      );

      patch.branch_id = branch.id;
    }

    const branchId = (patch.branch_id as string | undefined) ?? cart.branch_id;

    if (dto.order_type !== undefined) {
      if (branchId) {
        const s = await this.settings.get(branchId);

        this.assertAccepts(s, dto.order_type);
      }

      patch.order_type = dto.order_type;
    }

    if (dto.address_id !== undefined) {
      if (!session.customer_id) {
        throw new UnprocessableEntityException({
          code: 'DRC_LOGIN_REQUIRED',
          message:
            'Saved addresses need a signed-in customer; send "address" instead.',
        });
      }

      const owned = await this.db()('crm_customer_addresses')
        .withSchema(APP)
        .where({ id: dto.address_id, customer_id: session.customer_id })
        .select<{ id: string }[]>('id')
        .first();

      if (!owned) {
        throw new NotFoundException({
          code: 'DRC_ADDRESS_NOT_FOUND',
          message: 'The address was not found.',
        });
      }

      patch.address_id = dto.address_id;
      patch.address = null;
    }

    if (dto.address !== undefined) {
      patch.address = JSON.stringify(dto.address);
      patch.address_id = null;
    }

    if (dto.scheduled_for !== undefined) {
      patch.scheduled_for =
        dto.scheduled_for === null ? null : new Date(dto.scheduled_for);
    }

    if (dto.coupon_code !== undefined) {
      patch.coupon_code =
        dto.coupon_code === null ? null : dto.coupon_code.trim().toUpperCase();
    }

    if (dto.notes !== undefined) patch.notes = dto.notes;

    const [row] = await this.db()('drc_carts')
      .withSchema(APP)
      .where({ id: cart.id })
      .update(patch)
      .returning<CartRow[]>('*');

    return this.viewOf(row, session);
  }

  private assertAccepts(s: BranchSettingsRow, type: CustomerOrderType): void {
    const ok =
      (type === 'delivery' && s.accept_delivery) ||
      (type === 'pickup' && s.accept_pickup) ||
      (type === 'dine_in' && s.accept_dine_in);

    if (!ok) {
      throw new UnprocessableEntityException({
        code: 'DRC_ORDER_TYPE_DISABLED',
        message: `This branch does not take ${type} orders online.`,
        order_type: type,
      });
    }
  }

  async addLine(session: DrcSessionContext, dto: AddCartLineDto) {
    const cart = (await this.openCart(session)) as CartRow;

    if (!cart.branch_id) {
      throw new UnprocessableEntityException({
        code: 'DRC_BRANCH_REQUIRED',
        message:
          'Choose a branch first (PUT /public/direct/cart with branch_code).',
      });
    }

    const branch = await this.settings.branchById(cart.branch_id);
    const menu = await this.menu.branchMenu(
      branch.id,
      this.channelOf(cart.order_type),
    );
    const item = findItem(menu.categories, dto.item_id);

    if (!item) {
      throw new UnprocessableEntityException({
        code: 'DRC_ITEM_NOT_SOLD',
        message: 'This item is not on the menu of this branch.',
        item_id: dto.item_id,
      });
    }

    const issues: QuoteIssue[] = [];

    this.checkItem(item, dto.modifiers ?? [], issues, undefined);

    if (issues.length > 0) {
      throw new UnprocessableEntityException({
        code: issues[0].code,
        message: issues[0].message,
        issues,
      });
    }

    const modifiers = sortedModifiers(dto.modifiers ?? []);
    const same = (await this.lines(cart.id)).find(
      (line) =>
        line.item_id === dto.item_id &&
        JSON.stringify(sortedModifiers(line.modifiers)) ===
          JSON.stringify(modifiers) &&
        (line.notes ?? '') === (dto.notes ?? ''),
    );

    if (same) {
      await this.db()('drc_cart_lines')
        .withSchema(APP)
        .where({ id: same.id })
        .update({
          quantity: new Decimal(same.quantity).plus(dto.quantity).toFixed(3),
        });
    } else {
      const count = await this.db()('drc_cart_lines')
        .withSchema(APP)
        .where({ cart_id: cart.id })
        .count<{ count: string }[]>('id as count')
        .first();

      if (Number(count?.count ?? 0) >= 60) {
        throw new UnprocessableEntityException({
          code: 'DRC_CART_FULL',
          message: 'A cart holds at most 60 lines.',
        });
      }

      await this.db()('drc_cart_lines')
        .withSchema(APP)
        .insert({
          cart_id: cart.id,
          item_id: dto.item_id,
          quantity: qty(dto.quantity),
          modifiers: JSON.stringify(modifiers),
          notes: dto.notes ?? null,
        });
    }

    await this.touch(cart.id);

    return this.viewOf(cart, session);
  }

  async updateLine(
    session: DrcSessionContext,
    lineId: string,
    dto: UpdateCartLineDto,
  ) {
    const cart = (await this.openCart(session)) as CartRow;
    const patch: Record<string, unknown> = {};

    if (dto.quantity !== undefined) patch.quantity = qty(dto.quantity);
    if (dto.notes !== undefined) patch.notes = dto.notes;

    const count =
      Object.keys(patch).length === 0
        ? 1
        : await this.db()('drc_cart_lines')
            .withSchema(APP)
            .where({ id: lineId, cart_id: cart.id })
            .update(patch);

    if (count === 0) throw this.lineNotFound();

    await this.touch(cart.id);

    return this.viewOf(cart, session);
  }

  async removeLine(session: DrcSessionContext, lineId: string) {
    const cart = (await this.openCart(session)) as CartRow;
    const count = await this.db()('drc_cart_lines')
      .withSchema(APP)
      .where({ id: lineId, cart_id: cart.id })
      .delete();

    if (count === 0) throw this.lineNotFound();

    await this.touch(cart.id);

    return this.viewOf(cart, session);
  }

  async clear(session: DrcSessionContext) {
    const cart = (await this.openCart(session)) as CartRow;

    await this.db()('drc_cart_lines')
      .withSchema(APP)
      .where({ cart_id: cart.id })
      .delete();
    await this.db()('drc_cart_combos')
      .withSchema(APP)
      .where({ cart_id: cart.id })
      .delete();
    await this.db()('drc_carts').withSchema(APP).where({ id: cart.id }).update({
      coupon_code: null,
      scheduled_for: null,
      updated_at: new Date(),
    });

    return this.view(session);
  }

  private lineNotFound(): NotFoundException {
    return new NotFoundException({
      code: 'DRC_CART_LINE_NOT_FOUND',
      message: 'The cart line was not found.',
    });
  }

  private async touch(cartId: string): Promise<void> {
    await this.db()('drc_carts')
      .withSchema(APP)
      .where({ id: cartId })
      .update({ updated_at: new Date() });
  }

  /* a cart cannot be edited by two checkouts at once: marks it converted */
  async markConverted(trx: Knex.Transaction, cartId: string): Promise<boolean> {
    const count = await trx('drc_carts')
      .withSchema(APP)
      .where({ id: cartId, status: 'open' })
      .update({ status: 'converted', updated_at: new Date() });

    return count > 0;
  }

  channelOf(type: CustomerOrderType): SalesChannel {
    return POS_TYPE_OF[type] as SalesChannel;
  }

  /* ---------------- item / modifier check ---------------- */

  private checkItem(
    item: BranchMenuItem,
    selected: SelectedModifier[],
    issues: QuoteIssue[],
    lineId: string | undefined,
  ): { modifiers_total: Decimal; picked: QuoteLine['modifiers'] } {
    const base = { line_id: lineId, item_id: item.id };
    let total = new Decimal(0);
    const picked: QuoteLine['modifiers'] = [];

    if (!item.available) {
      issues.push({
        ...base,
        code: 'DRC_ITEM_UNAVAILABLE',
        message: `${item.name} is not available now.`,
        reason: item.unavailable_reason,
      });
    }

    if (item.is_open_price || item.price === null) {
      issues.push({
        ...base,
        code: item.is_open_price ? 'DRC_ITEM_OPEN_PRICE' : 'DRC_ITEM_NO_PRICE',
        message: `${item.name} cannot be ordered online.`,
      });
    }

    const seen = new Set<string>();
    const countByGroup = new Map<string, number>();

    for (const sel of selected) {
      const group = item.modifier_groups.find((g) => g.id === sel.group_id);
      const option = group?.options.find((o) => o.id === sel.option_id);

      if (!group || !option) {
        issues.push({
          ...base,
          code: 'DRC_MODIFIER_INVALID',
          message: 'A selected option is not offered for this item.',
          group_id: sel.group_id,
          option_id: sel.option_id,
        });
        continue;
      }

      if (seen.has(sel.option_id)) {
        issues.push({
          ...base,
          code: 'DRC_MODIFIER_DUPLICATE',
          message: 'The same option was selected twice.',
          option_id: sel.option_id,
        });
        continue;
      }

      seen.add(sel.option_id);
      countByGroup.set(group.id, (countByGroup.get(group.id) ?? 0) + 1);
      total = total.plus(option.price_delta);
      picked.push({
        group_id: group.id,
        option_id: option.id,
        name: option.name,
        price_delta: money(option.price_delta),
      });
    }

    for (const group of item.modifier_groups) {
      const count = countByGroup.get(group.id) ?? 0;
      const min = group.is_required
        ? Math.max(1, group.min_select)
        : group.min_select;

      if (count < min || count > group.max_select) {
        issues.push({
          ...base,
          code: 'DRC_MODIFIER_COUNT',
          message: `Choose between ${min} and ${group.max_select} options of "${group.name}".`,
          group_id: group.id,
          min_select: min,
          max_select: group.max_select,
        });
      }
    }

    return { modifiers_total: total, picked };
  }

  /* ---------------- the quote ---------------- */

  async quote(cart: CartRow, session: DrcSessionContext): Promise<Quote> {
    const issues: QuoteIssue[] = [];
    const warnings: string[] = [];
    const empty = (): Quote => ({
      branch: null,
      order_type: cart.order_type,
      channel: POS_TYPE_OF[cart.order_type],
      currency_code: null,
      scheduled_for: cart.scheduled_for,
      lines: [],
      subtotal: money(0),
      discount_total: money(0),
      delivery_fee: money(0),
      delivery_fee_discount: money(0),
      total: money(0),
      applied_promotions: [],
      coupon: null,
      delivery: null,
      needs_address: false,
      allergens: [],
      payment_options: {
        cod: { available: false, reason: 'NO_BRANCH', max_amount: null },
        online: { available: false, reason: 'NO_BRANCH' },
      },
      issues,
      warnings,
      quote_hash: sha256('empty'),
    });

    if (!cart.branch_id) return empty();

    const branch = await this.settings.branchById(cart.branch_id);
    const settings = await this.settings.get(branch.id);

    if (!settings.online_enabled) {
      issues.push({
        code: 'DRC_ONLINE_DISABLED',
        message: 'This branch does not take online orders.',
      });

      return empty();
    }

    try {
      this.assertAccepts(settings, cart.order_type);
    } catch {
      issues.push({
        code: 'DRC_ORDER_TYPE_DISABLED',
        message: `This branch does not take ${cart.order_type} orders online.`,
      });
    }

    const menu = await this.menu.branchMenu(
      branch.id,
      this.channelOf(cart.order_type),
    );
    const categoryOf = new Map<string, string>();

    walkItems(menu.categories, (item, category) =>
      categoryOf.set(item.id, category.id),
    );

    const rows = await this.lines(cart.id);
    const lines: QuoteLine[] = [];
    const engineLines: CartLineInput[] = [];
    const allergens = new Set<string>();
    let subtotal = new Decimal(0);

    for (const row of rows) {
      const item = findItem(menu.categories, row.item_id);

      if (!item) {
        issues.push({
          line_id: row.id,
          item_id: row.item_id,
          code: 'DRC_ITEM_NOT_SOLD',
          message: 'This item is no longer on the menu of this branch.',
        });
        continue;
      }

      const before = issues.length;
      const { modifiers_total: mods, picked } = this.checkItem(
        item,
        row.modifiers,
        issues,
        row.id,
      );
      const unit = new Decimal(item.price ?? 0);
      const lineTotal = unit.plus(mods).times(row.quantity);

      subtotal = subtotal.plus(lineTotal);

      for (const a of item.allergens) allergens.add(String(a));

      lines.push({
        line_id: row.id,
        item_id: item.id,
        name: item.name,
        names: item.names,
        quantity: qty(row.quantity),
        unit_price: money(unit),
        modifiers_total: money(mods),
        line_total: money(lineTotal),
        modifiers: picked,
        notes: row.notes,
        image_url: item.image_url,
        allergens: item.allergens.map(String),
        available: issues.length === before,
      });
      engineLines.push({
        line_no: lines.length,
        menu_item_id: item.id,
        category_id: categoryOf.get(item.id),
        quantity: qty(row.quantity),
        unit_price: money(unit),
        modifiers_total: money(mods),
      });
    }

    /* N8_MISC: combo lines of the cart (priced from the branch menu) */
    const comboRows = await this.db()('drc_cart_combos')
      .withSchema(APP)
      .where({ cart_id: cart.id })
      .orderBy('created_at', 'asc')
      .select<
        {
          id: string;
          combo_id: string;
          quantity: string;
          selections: ComboSelection[];
          notes: string | null;
        }[]
      >('id', 'combo_id', 'quantity', 'selections', 'notes');

    for (const row of comboRows) {
      const combo = menu.combos.find(
        (candidate) => candidate.id === row.combo_id,
      );

      if (!combo) {
        issues.push({
          line_id: row.id,
          code: 'DRC_COMBO_UNAVAILABLE',
          message: 'This combo is no longer on the menu of this branch.',
          combo_id: row.combo_id,
        });
        continue;
      }

      const before = issues.length;
      const priced = priceCombo(combo, row.selections, issues, row.id);

      if (!priced) continue;

      const comboTotal = priced.unit_price.times(row.quantity);

      subtotal = subtotal.plus(comboTotal);

      for (const a of combo.allergens) allergens.add(String(a));

      lines.push({
        line_id: row.id,
        item_id: priced.components[0].item_id,
        name: combo.name,
        names: combo.names,
        quantity: qty(row.quantity),
        unit_price: money(priced.unit_price),
        modifiers_total: money(0),
        line_total: money(comboTotal),
        modifiers: [],
        notes: row.notes,
        image_url: combo.image_url,
        allergens: combo.allergens.map(String),
        available: issues.length === before,
        combo: { combo_id: combo.id, components: priced.components },
      });
    }

    /* delivery: zone, fee, minimum order */
    let delivery: Quote['delivery'] = null;
    let deliveryFee = new Decimal(0);
    let needsAddress = false;

    if (cart.order_type === 'delivery') {
      const address = await this.addressOf(cart, session);

      if (!address) {
        needsAddress = true;
      } else {
        const hit = await this.coverage.resolveZone(
          branch,
          address.latitude,
          address.longitude,
          Number(subtotal.toFixed(3)),
        );

        if (!hit) {
          issues.push({
            code: 'DRC_ADDRESS_OUT_OF_ZONE',
            message:
              'The address is outside the delivery zones of this branch.',
            branch_code: branch.code,
          });
        } else {
          deliveryFee = new Decimal(hit.delivery_fee);

          const missing = new Decimal(hit.min_order_amount).minus(subtotal);

          delivery = {
            zone_id: hit.zone_id,
            zone_name: hit.zone_name,
            eta_minutes: hit.eta_minutes,
            min_order_amount: hit.min_order_amount,
            below_min_order: missing.greaterThan(0) && lines.length > 0,
            amount_missing: missing.greaterThan(0) ? money(missing) : null,
          };

          if (delivery.below_min_order) {
            issues.push({
              code: 'DRC_BELOW_MIN_ORDER',
              message: 'The order is below the minimum for this delivery zone.',
              min_order_amount: hit.min_order_amount,
              amount_missing: delivery.amount_missing,
            });
          }
        }
      }
    }

    /* scheduling */
    if (cart.scheduled_for) {
      const at = cart.scheduled_for.getTime();
      const now = Date.now();

      if (!settings.accept_scheduled) {
        issues.push({
          code: 'DRC_SCHEDULING_DISABLED',
          message: 'This branch does not take scheduled orders.',
        });
      } else if (at < now + settings.min_prep_minutes * 60_000) {
        issues.push({
          code: 'DRC_SCHEDULE_TOO_SOON',
          message: `Schedule at least ${settings.min_prep_minutes} minutes ahead.`,
          min_prep_minutes: settings.min_prep_minutes,
        });
      } else if (at > now + settings.schedule_max_days * 86_400_000) {
        issues.push({
          code: 'DRC_SCHEDULE_TOO_FAR',
          message: `Schedule at most ${settings.schedule_max_days} days ahead.`,
          schedule_max_days: settings.schedule_max_days,
        });
      }
    }

    /* promotions (never blocks the cart: a failure only means no discount) */
    let discount = new Decimal(0);
    let feeDiscount = new Decimal(0);
    let applied: Quote['applied_promotions'] = [];
    let coupon: Quote['coupon'] = null;

    if (engineLines.length > 0) {
      try {
        const out = await this.promotions.evaluateOrder(this.db(), {
          lines: engineLines,
          customerId: session.customer_id,
          branchId: branch.id,
          orderType: POS_TYPE_OF[cart.order_type],
          couponCodes: cart.coupon_code ? [cart.coupon_code] : [],
          deliveryFee: money(deliveryFee),
        });

        discount = new Decimal(out.result.totals.total_promo_discount);
        feeDiscount = new Decimal(out.result.totals.delivery_fee_discount);
        applied = out.result.applied.map((a) => ({
          code: a.code,
          name_ar: a.name_ar,
          name_en: a.name_en,
          total_discount: money(a.total_discount),
        }));

        const check = out.coupons[0];

        if (check) {
          coupon = {
            code: check.code,
            valid: check.valid,
            reason_code: check.reason_code,
          };
        }
      } catch (error) {
        warnings.push(`PROMOTIONS_UNAVAILABLE: ${errorMessage(error)}`);
      }
    }

    if (cart.coupon_code && !coupon) {
      coupon = {
        code: cart.coupon_code,
        valid: false,
        reason_code: 'NOT_EVALUATED',
      };
    }

    if (discount.greaterThan(subtotal)) discount = subtotal;

    const feeNet = Decimal.max(deliveryFee.minus(feeDiscount), 0);
    const total = subtotal.minus(discount).plus(feeNet);
    const cod = this.codOption(settings, total, lines.length > 0);

    const quote: Quote = {
      branch: { id: branch.id, code: branch.code, name: branch.name },
      order_type: cart.order_type,
      channel: POS_TYPE_OF[cart.order_type],
      currency_code: branch.currency_code,
      scheduled_for: cart.scheduled_for,
      lines,
      subtotal: money(subtotal),
      discount_total: money(discount),
      delivery_fee: money(deliveryFee),
      delivery_fee_discount: money(feeDiscount),
      total: money(total),
      applied_promotions: applied,
      coupon,
      delivery,
      needs_address: needsAddress,
      allergens: [...allergens].sort(),
      payment_options: {
        cod,
        online: settings.online_payment_enabled
          ? { available: true, reason: null }
          : { available: false, reason: 'ONLINE_PAYMENT_DISABLED' },
      },
      issues,
      warnings,
      quote_hash: '',
    };

    quote.quote_hash = sha256(
      JSON.stringify({
        b: branch.id,
        t: cart.order_type,
        l: lines.map((l) => [
          l.item_id,
          l.quantity,
          l.modifiers.map((m) => m.option_id),
          l.line_total,
          l.combo?.combo_id ?? null,
        ]),
        f: quote.delivery_fee,
        d: quote.discount_total,
        total: quote.total,
      }),
    );

    return quote;
  }

  /* BR-DRC-06: cash on delivery with a per-branch cap */
  private codOption(
    s: BranchSettingsRow,
    total: Decimal,
    hasLines: boolean,
  ): Quote['payment_options']['cod'] {
    const max = s.cod_max_amount;

    if (!s.cod_enabled)
      return { available: false, reason: 'COD_DISABLED', max_amount: max };

    if (hasLines && max !== null && total.greaterThan(max)) {
      return {
        available: false,
        reason: 'COD_CAP_EXCEEDED',
        max_amount: money(max),
      };
    }

    return {
      available: true,
      reason: null,
      max_amount: max === null ? null : money(max),
    };
  }

  /* the delivery address of the cart: a saved one (customer) or the one-off JSON */
  async addressOf(
    cart: CartRow,
    session: DrcSessionContext,
  ): Promise<AddressInput | null> {
    if (cart.address_id && session.customer_id) {
      const row = await this.db()('crm_customer_addresses')
        .withSchema(APP)
        .where({ id: cart.address_id, customer_id: session.customer_id })
        .select<AddressRow[]>('*')
        .first();

      if (row && row.latitude !== null && row.longitude !== null) {
        return {
          label: row.label,
          line1: row.line1,
          line2: row.line2,
          city: row.city,
          area: row.area,
          building: row.building,
          notes: row.notes,
          latitude: Number(row.latitude),
          longitude: Number(row.longitude),
        };
      }

      return null;
    }

    return cart.address;
  }

  /* used by checkout */
  async conflictIfEmpty(cart: CartRow): Promise<void> {
    const rows = await this.lines(cart.id);
    const combos = await this.db()('drc_cart_combos')
      .withSchema(APP)
      .where({ cart_id: cart.id })
      .count<{ count: string }[]>('id as count')
      .first();

    if (rows.length === 0 && Number(combos?.count ?? 0) === 0) {
      throw new ConflictException({
        code: 'DRC_CART_EMPTY',
        message: 'The cart is empty.',
      });
    }
  }

  async branchOf(cart: CartRow): Promise<BranchLite | null> {
    return cart.branch_id ? this.settings.branchById(cart.branch_id) : null;
  }
}
