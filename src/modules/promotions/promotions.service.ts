import { Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';

import { CouponRefusal, CouponsService } from './coupons.service';
import type { CouponRow } from './coupons.service';
import { evaluateCart, limitScopes } from './engine/engine';
import type {
  CatalogItem,
  CounterValue,
  CustomerInfo,
  EngineCart,
  EngineContext,
  EngineLine,
  EvaluationResult,
  PromoDef,
  VipPolicy,
} from './engine/engine.types';
import type { GiftWant } from './prm-gifts.types';
import {
  commitGrants,
  replacePendingGrants,
  reverseGrants,
} from './prm-points-grants';
import { PromotionCompilerService } from './promotion-compiler.service';
import { PromotionMarginService } from './promotion-margin.service';
import { PromotionSettingsService } from './promotion-settings.service';
import { APP, conflict, notFound, unprocessable } from './promotions.common';
import type { Db } from './promotions.common';

const UUID_RE =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

export interface CartLineInput {
  line_no?: number;
  menu_item_id: string;
  category_id?: string;
  quantity: string;
  unit_price: string;
  modifiers_total?: string;
  tax_rate?: string;
}

export interface EvaluateInput {
  orderId?: string | null;
  lines?: CartLineInput[];
  customerId?: string | null;
  branchId?: string;
  channel?: string;
  orderType?: string | null;
  now?: Date;
  couponCodes?: string[];
  deliveryFee?: string;
  paymentMethod?: string | null;
  manualDiscountTotal?: string;
  /* preview: run this (possibly draft) promotion on top of the live ones */
  promotionId?: string;
  /* with promotionId: run that promotion alone (simulation) instead of on top of the live ones */
  isolate?: boolean;
  ignoreUsage?: boolean;
  marginOverrideApproved?: boolean;
}

export interface CouponCheck {
  code: string;
  valid: boolean;
  promotion_id: string | null;
  promotion_code: string | null;
  reason_code: string | null;
  message: string | null;
}

export interface EvaluateOutput {
  result: EvaluationResult;
  ruleset_version: string;
  coupons: CouponCheck[];
  order_id: string | null;
  branch_id: string;
  business_date: string | null;
  channel: string;
  order_type: string | null;
  customer_id: string | null;
  previewed_promotion_id: string | null;
}

export interface DiscountRow {
  line_id: string;
  amount: string;
  promotion_id: string;
  promotion_code: string;
  name_ar: string;
  source: 'promotion';
  kind: 'amount';
}

export interface OrderHead {
  id: string;
  branch_id: string;
  business_date: string;
  order_type: string;
  customer_id: string | null;
  status: string;
}

export interface OrderLineRow {
  id: string;
  line_no: number;
  item_id: string;
  name: string;
  quantity: string;
  unit_price: string;
  modifiers_total: string;
  tax_group_code: string | null;
}

export interface BranchRow {
  id: string;
  timezone_code: string | null;
}

export interface CustomerRow {
  id: string;
  lifetime_spend: string;
  lifetime_orders: number;
  first_order_at: Date | null;
  last_order_at: Date | null;
  segment_code: string;
  dob: string | null;
}

export interface VipRow {
  tier_id: string;
  tier_code: string | null;
  discount_type: 'percentage' | 'amount';
  discount_value: string;
  max_discount_amount: string | null;
  stackable: boolean;
}

export interface SegmentRules {
  min_spend?: number;
  max_spend?: number;
  min_visits?: number;
  max_visits?: number;
  last_order_older_than_days?: number;
  last_order_within_days?: number;
  health?: string[];
  vip_tier_ids?: string[];
}

export interface ApplicationRow {
  id: string;
  order_id: string;
  branch_id: string;
  promotion_id: string;
  promotion_code: string;
  total_discount: string;
  delivery_fee_discount: string;
  coupon_id: string | null;
  customer_id: string | null;
  business_date: string;
  applied_offline: boolean;
  status: string;
}

export function channelOf(orderType: string | null): string {
  switch (orderType) {
    case 'delivery':
      return 'delivery';
    case 'takeaway':
      return 'takeaway';
    case 'qr_order':
      return 'qr';
    case 'kiosk':
      return 'kiosk';
    case 'drive_thru':
      return 'drive_thru';
    default:
      return 'dine_in';
  }
}

function money4(value: Decimal.Value): string {
  return new Decimal(value).toFixed(4);
}

/*
 * The runtime side of the engine: loads everything a decision needs (cart,
 * customer, VIP policy, counters, costs, settings), runs the pure engine, and
 * records / commits / reverses what it decided. POS calls these methods with
 * its own transaction (see NOTES.md for the exact wiring).
 */
@Injectable()
export class PromotionsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly compiler: PromotionCompilerService,
    private readonly settings: PromotionSettingsService,
    private readonly margin: PromotionMarginService,
    private readonly coupons: CouponsService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* lets a controller run the transactional methods below */
  async withTransaction<T>(
    fn: (trx: Knex.Transaction) => Promise<T>,
  ): Promise<T> {
    return this.db().transaction(fn);
  }

  /* ----------------------------- loaders ---------------------------- */

  private async loadOrder(
    db: Db,
    orderId: string,
  ): Promise<{ head: OrderHead; lines: OrderLineRow[] }> {
    const head = await db('pos_orders')
      .withSchema(APP)
      .where({ id: orderId })
      .select<OrderHead[]>(
        'id',
        'branch_id',
        'business_date',
        'order_type',
        'customer_id',
        'status',
      )
      .first();

    if (!head)
      throw notFound('PRM_ORDER_NOT_FOUND', 'The order was not found.');

    /* the free-gift lines the promotions themselves added (prm_gift_lines) are not part of the cart the engine judges */
    const lines = await db('pos_order_lines')
      .withSchema(APP)
      .where({ order_id: orderId, status: 'active' })
      .whereNotExists(
        db('prm_gift_lines')
          .withSchema(APP)
          .whereRaw('prm_gift_lines.line_id = pos_order_lines.id')
          .whereIn('prm_gift_lines.status', ['pending', 'committed'])
          .select(db.raw('1')),
      )
      .orderBy('line_no')
      .select<OrderLineRow[]>(
        'id',
        'line_no',
        'item_id',
        'name',
        'quantity',
        'unit_price',
        'modifiers_total',
        'tax_group_code',
      );

    return { head, lines };
  }

  private async taxRates(
    db: Db,
    codes: string[],
    date: string | null,
  ): Promise<Map<string, string>> {
    const out = new Map<string, string>();

    if (codes.length === 0) return out;

    const day = date ?? new Date().toISOString().slice(0, 10);
    const rows = await db('tax_rates as r')
      .withSchema(APP)
      .join('tax_groups as g', 'g.id', 'r.tax_group_id')
      .whereIn('g.code', codes)
      .whereNull('r.cancelled_at')
      .where('r.effective_from', '<=', day)
      .where((b) => {
        void b.whereNull('r.effective_to').orWhere('r.effective_to', '>=', day);
      })
      .orderBy('r.effective_from', 'desc')
      .select<{ code: string; rate_value: string }[]>(
        'g.code as code',
        'r.rate_value as rate_value',
      );

    for (const row of rows) {
      if (!out.has(row.code))
        out.set(row.code, new Decimal(row.rate_value).div(100).toFixed(4));
    }

    return out;
  }

  /* item -> own category plus every ancestor, and name / price for suggestions */
  private async catalogFor(
    db: Db,
    itemIds: string[],
    explicitCategory: Map<string, string>,
  ): Promise<{
    catalog: Record<string, CatalogItem>;
    categories: Map<string, string[]>;
  }> {
    const ids = [...new Set(itemIds)].slice(0, 600);
    const catalog: Record<string, CatalogItem> = {};
    const categories = new Map<string, string[]>();

    if (ids.length === 0) return { catalog, categories };

    const items = await db('mnu_items')
      .withSchema(APP)
      .whereIn('id', ids)
      .select<
        {
          id: string;
          name: string;
          base_price: string;
          category_id: string | null;
        }[]
      >('id', 'name', 'base_price', 'category_id');
    const roots = new Set<string>();

    for (const item of items) {
      const cat = explicitCategory.get(item.id) ?? item.category_id;

      if (cat) roots.add(cat);
    }

    const chains = new Map<string, string[]>();

    if (roots.size > 0) {
      const raw: { rows: { root_id: string; id: string }[] } = await db.raw(
        `WITH RECURSIVE up(root_id, id, parent_category_id, depth) AS (
           SELECT c.id, c.id, c.parent_category_id, 0
             FROM ${APP}.mnu_categories c WHERE c.id = ANY(?::uuid[])
           UNION ALL
           SELECT up.root_id, p.id, p.parent_category_id, up.depth + 1
             FROM up JOIN ${APP}.mnu_categories p ON p.id = up.parent_category_id
            WHERE up.depth < 8
         )
         SELECT root_id, id FROM up`,
        [[...roots]],
      );

      for (const row of raw.rows) {
        const list = chains.get(row.root_id) ?? [];

        list.push(row.id);
        chains.set(row.root_id, list);
      }
    }

    for (const item of items) {
      const cat = explicitCategory.get(item.id) ?? item.category_id;
      const chain = cat ? (chains.get(cat) ?? [cat]) : [];

      categories.set(item.id, chain);
      catalog[item.id] = {
        name: item.name,
        base_price: money4(item.base_price),
        category_ids: chain,
      };
    }

    return { catalog, categories };
  }

  private daysToBirthday(dob: string | null, today: Date): number | null {
    if (!dob) return null;

    const [, m, d] = dob.split('-').map(Number);

    if (!m || !d) return null;

    let next = Date.UTC(today.getUTCFullYear(), m - 1, d);
    const start = Date.UTC(
      today.getUTCFullYear(),
      today.getUTCMonth(),
      today.getUTCDate(),
    );

    if (next < start) next = Date.UTC(today.getUTCFullYear() + 1, m - 1, d);

    return Math.round((next - start) / 86_400_000);
  }

  private async customerInfo(
    db: Db,
    customerId: string | null,
    now: Date,
  ): Promise<{ customer: CustomerInfo | null; vip: VipPolicy | null }> {
    if (!customerId) return { customer: null, vip: null };

    const row = await db('crm_customers')
      .withSchema(APP)
      .where({ id: customerId })
      .select<CustomerRow[]>(
        'id',
        'lifetime_spend',
        'lifetime_orders',
        'first_order_at',
        'last_order_at',
        'segment_code',
        'dob',
      )
      .first();

    if (!row) return { customer: null, vip: null };

    const vipRow = await db('crm_customer_vip_status as s')
      .withSchema(APP)
      .join('crm_vip_tiers as t', 't.id', 's.tier_id')
      .leftJoin('crm_vip_discount_policies as p', 'p.tier_id', 's.tier_id')
      .where('s.customer_id', customerId)
      .select<
        (Omit<VipRow, 'discount_type' | 'discount_value' | 'stackable'> & {
          discount_type: VipRow['discount_type'] | null;
          discount_value: string | null;
          stackable: boolean | null;
        })[]
      >(
        's.tier_id as tier_id',
        't.tier_code as tier_code',
        'p.discount_type as discount_type',
        'p.discount_value as discount_value',
        'p.max_discount_amount as max_discount_amount',
        'p.stackable as stackable',
      )
      .first();
    const segments = await db('crm_segments')
      .withSchema(APP)
      .where({ is_active: true })
      .select<{ id: string; rules: SegmentRules }[]>('id', 'rules');
    const day = 86_400_000;
    const lastDays = row.last_order_at
      ? Math.floor((now.getTime() - row.last_order_at.getTime()) / day)
      : null;
    const spend = new Decimal(row.lifetime_spend);
    const segmentIds = segments
      .filter(({ rules }) => {
        if (rules.min_spend !== undefined && spend.lt(rules.min_spend))
          return false;
        if (rules.max_spend !== undefined && spend.gt(rules.max_spend))
          return false;
        if (
          rules.min_visits !== undefined &&
          row.lifetime_orders < rules.min_visits
        )
          return false;
        if (
          rules.max_visits !== undefined &&
          row.lifetime_orders > rules.max_visits
        )
          return false;
        if (rules.health?.length && !rules.health.includes(row.segment_code))
          return false;
        if (
          rules.vip_tier_ids?.length &&
          !(vipRow && rules.vip_tier_ids.includes(vipRow.tier_id))
        ) {
          return false;
        }
        if (rules.last_order_older_than_days !== undefined) {
          if (lastDays === null || lastDays < rules.last_order_older_than_days)
            return false;
        }
        if (rules.last_order_within_days !== undefined) {
          if (lastDays === null || lastDays > rules.last_order_within_days)
            return false;
        }

        return true;
      })
      .map((s) => s.id);
    const customer: CustomerInfo = {
      id: row.id,
      segment_ids: segmentIds,
      health_segment: row.segment_code,
      vip_tier_id: vipRow?.tier_id ?? null,
      vip_tier_code: vipRow?.tier_code ?? null,
      is_first_order: row.lifetime_orders === 0 || row.first_order_at === null,
      lifetime_spend: money4(row.lifetime_spend),
      lifetime_orders: row.lifetime_orders,
      birthday_in_days: this.daysToBirthday(row.dob, now),
    };
    const vip: VipPolicy | null =
      vipRow && vipRow.discount_type && vipRow.discount_value
        ? {
            tier_id: vipRow.tier_id,
            tier_code: vipRow.tier_code,
            discount_type: vipRow.discount_type,
            discount_value: vipRow.discount_value,
            max_discount_amount: vipRow.max_discount_amount,
            stackable: vipRow.stackable ?? false,
          }
        : null;

    return { customer, vip };
  }

  private async loadCounters(
    db: Db,
    defs: PromoDef[],
    customerId: string | null,
    branchId: string,
    businessDate: string,
  ): Promise<Record<string, Record<string, CounterValue>>> {
    const out: Record<string, Record<string, CounterValue>> = {};
    const wanted = new Map<string, Set<string>>();
    const byCode = new Map<string, string>();

    for (const def of defs) {
      byCode.set(def.code, def.id);

      const keys = limitScopes(
        def.limits,
        customerId,
        branchId,
        businessDate,
      ).map((s) => s.key);

      if (keys.length > 0) wanted.set(def.code, new Set(keys));
    }

    if (wanted.size === 0) return out;

    const rows = await db('prm_usage_counters')
      .withSchema(APP)
      .whereIn('promotion_code', [...wanted.keys()])
      .select<
        {
          promotion_code: string;
          scope_key: string;
          used_count: number;
          used_amount: string;
        }[]
      >('promotion_code', 'scope_key', 'used_count', 'used_amount');

    for (const row of rows) {
      if (!wanted.get(row.promotion_code)?.has(row.scope_key)) continue;

      const id = byCode.get(row.promotion_code);

      if (!id) continue;

      (out[id] ??= {})[row.scope_key] = {
        used_count: row.used_count,
        used_amount: money4(row.used_amount),
      };
    }

    return out;
  }

  /* ----------------------------- evaluate --------------------------- */

  /*
   * Pure-ish: reads only. Safe to call on every cart change; nothing is
   * recorded here (see applyToOrder).
   */
  async evaluateOrder(db: Db, input: EvaluateInput): Promise<EvaluateOutput> {
    const now = input.now ?? new Date();
    let branchId = input.branchId ?? null;
    let orderType = input.orderType ?? null;
    let customerId = input.customerId ?? null;
    let businessDate: string | null = null;
    let engineLines: EngineLine[] = [];
    let orderId: string | null = null;
    let manual = input.manualDiscountTotal ?? '0';

    if (input.orderId) {
      const { head, lines } = await this.loadOrder(db, input.orderId);

      orderId = head.id;
      branchId = head.branch_id;
      orderType = input.orderType ?? head.order_type;
      customerId =
        input.customerId === undefined ? head.customer_id : input.customerId;
      businessDate = head.business_date;

      const rates = await this.taxRates(
        db,
        [
          ...new Set(
            lines
              .map((l) => l.tax_group_code)
              .filter((c): c is string => c !== null),
          ),
        ],
        businessDate,
      );

      engineLines = lines.map((l) => ({
        key: l.id,
        line_no: l.line_no,
        item_id: l.item_id,
        name: l.name,
        category_ids: [],
        quantity: l.quantity,
        unit_price: money4(new Decimal(l.unit_price).plus(l.modifiers_total)),
        tax_rate: l.tax_group_code
          ? (rates.get(l.tax_group_code) ?? null)
          : null,
      }));

      if (input.manualDiscountTotal === undefined) {
        const sum = await db('pos_order_discounts')
          .withSchema(APP)
          .where({ order_id: orderId, status: 'active' })
          .whereIn('source', ['manual', 'comp'])
          .select<{ total: string | null }[]>(
            db.raw('SUM(amount)::text AS total'),
          )
          .first();

        manual = sum?.total ?? '0';
      }
    } else {
      if (!input.lines || input.lines.length === 0) {
        throw unprocessable(
          'PRM_CART_EMPTY',
          'Send an order_id or at least one line.',
        );
      }

      engineLines = input.lines.map((l, i) => ({
        key: `L${i + 1}`,
        line_no: l.line_no ?? i + 1,
        item_id: l.menu_item_id,
        name: null,
        category_ids: [],
        quantity: l.quantity,
        unit_price: money4(
          new Decimal(l.unit_price).plus(l.modifiers_total ?? '0'),
        ),
        tax_rate: l.tax_rate ?? null,
      }));
    }

    if (!branchId)
      throw unprocessable('PRM_BRANCH_REQUIRED', 'branch_id is required.');

    const channel = input.channel ?? channelOf(orderType);
    const branch = await db('branches')
      .withSchema(APP)
      .where({ id: branchId })
      .select<BranchRow[]>('id', 'timezone_code')
      .first();

    if (!branch)
      throw notFound('PRM_BRANCH_NOT_FOUND', 'The branch was not found.');

    /* the promotions to run on */
    let defs = await this.compiler.loadActive(db);
    let previewed: string | null = null;

    if (input.promotionId) {
      const draft = await this.compiler.compile(db, input.promotionId);

      if (!draft)
        throw notFound('PRM_NOT_FOUND', 'The promotion was not found.');

      const [withConflicts] = await this.compiler.attachConflicts(db, [draft]);

      defs = input.isolate
        ? [draft]
        : [
            ...defs.filter((d) => d.code !== draft.code),
            withConflicts ?? draft,
          ];
      previewed = draft.id;
    }

    /* catalog: cart items plus every item a promotion names */
    const referenced = (JSON.stringify(defs).match(UUID_RE) ?? []).map((s) =>
      s.toLowerCase(),
    );
    const explicit = new Map<string, string>();

    if (!input.orderId && input.lines) {
      for (const l of input.lines)
        if (l.category_id) explicit.set(l.menu_item_id, l.category_id);
    }

    const { catalog, categories } = await this.catalogFor(
      db,
      [...engineLines.map((l) => l.item_id), ...referenced],
      explicit,
    );

    for (const line of engineLines)
      line.category_ids = categories.get(line.item_id) ?? [];

    /* coupons */
    const checks: CouponCheck[] = [];
    const matches: { code: string; promotion_id: string }[] = [];

    for (const raw of [
      ...new Set((input.couponCodes ?? []).map((c) => c.trim().toUpperCase())),
    ]) {
      const check = await this.checkCoupon(
        db,
        raw,
        defs,
        customerId,
        orderId,
        now,
      );

      checks.push(check);

      if (check.valid && check.promotion_id) {
        matches.push({ code: raw, promotion_id: check.promotion_id });
      }
    }

    const settingsRow = await this.settings.get(db);
    const policies = await this.margin.loadPolicies(db);
    const { customer, vip } = await this.customerInfo(db, customerId, now);
    const counters = input.ignoreUsage
      ? {}
      : await this.loadCounters(
          db,
          defs,
          customerId,
          branchId,
          businessDate ?? now.toISOString().slice(0, 10),
        );
    const costs =
      policies.length > 0
        ? await this.margin.itemCosts(
            engineLines.map((l) => l.item_id),
            branchId,
          )
        : {};
    const ctx: EngineContext = {
      branch_id: branchId,
      branch_timezone: branch.timezone_code ?? 'Asia/Amman',
      business_date: businessDate,
      channel,
      order_type: orderType,
      now,
      customer,
      coupon_matches: matches,
      payment_method: input.paymentMethod ?? null,
      catalog,
      counters,
      vip,
      manual_discount_total: money4(manual),
      margin_policies: policies,
      item_costs: costs,
      margin_override_approved: input.marginOverrideApproved ?? false,
      settings: this.settings.engineSettings(settingsRow),
      ignore_schedule: previewed !== null,
      ignore_usage: input.ignoreUsage ?? false,
    };
    const cart: EngineCart = {
      lines: engineLines,
      delivery_fee: input.deliveryFee ?? '0',
    };
    const result = evaluateCart(defs, cart, ctx);

    return {
      result,
      ruleset_version: await this.compiler.currentRulesetVersion(db),
      coupons: checks,
      order_id: orderId,
      branch_id: branchId,
      business_date: businessDate,
      channel,
      order_type: orderType,
      customer_id: customerId,
      previewed_promotion_id: previewed,
    };
  }

  private async checkCoupon(
    db: Db,
    code: string,
    defs: PromoDef[],
    customerId: string | null,
    orderId: string | null,
    now: Date,
  ): Promise<CouponCheck> {
    const base = { code, promotion_id: null, promotion_code: null };

    try {
      const coupon = await this.coupons.inspect(
        db,
        await this.coupons.findByCode(db, code),
        { customerId, orderId, now },
      );
      const def = defs.find((d) => d.code === coupon.promotion_code);

      if (!def) {
        return {
          ...base,
          valid: false,
          promotion_code: coupon.promotion_code,
          reason_code: 'COUPON_PROMOTION_INACTIVE',
          message: 'The promotion behind this coupon is not running.',
        };
      }

      return {
        code,
        valid: true,
        promotion_id: def.id,
        promotion_code: def.code,
        reason_code: null,
        message: null,
      };
    } catch (error) {
      if (error instanceof CouponRefusal) {
        return {
          ...base,
          valid: false,
          reason_code: error.code,
          message: error.message,
        };
      }

      throw error;
    }
  }

  /* ------------------------------ apply ----------------------------- */

  /*
   * Evaluates the order and stores the result as "pending" applications
   * (replacing the previous pending ones). Returns the rows POS must write
   * into pos_order_discounts, and the VIP decision it must honour.
   */
  async applyToOrder(
    trx: Knex.Transaction,
    orderId: string,
    input: {
      couponCodes?: string[];
      paymentMethod?: string | null;
      userId?: string | null;
      now?: Date;
    },
  ) {
    const out = await this.evaluateOrder(trx, {
      orderId,
      couponCodes: input.couponCodes,
      paymentMethod: input.paymentMethod,
      now: input.now,
    });
    const head = await trx('pos_orders')
      .withSchema(APP)
      .where({ id: orderId })
      .select<{ status: string; business_date: string }[]>(
        'status',
        'business_date',
      )
      .first();

    if (!head)
      throw notFound('PRM_ORDER_NOT_FOUND', 'The order was not found.');

    const committed = await trx('prm_applications')
      .withSchema(APP)
      .where({ order_id: orderId, status: 'committed' })
      .select<{ id: string }[]>('id')
      .first();

    if (committed) {
      throw conflict(
        'PRM_ORDER_ALREADY_COMMITTED',
        'The promotions of this order are already final; reverse them first.',
      );
    }

    await trx('prm_applications')
      .withSchema(APP)
      .where({ order_id: orderId, status: 'pending' })
      .del();
    /* FR-PRM-011: the points effects (x2, bonus) of what applies now, for LOY */
    await replacePendingGrants(
      trx,
      orderId,
      out.result.points.map((g) => ({
        promotion_id: g.promotion_id,
        promotion_code:
          out.result.applied.find((a) => a.promotion_id === g.promotion_id)
            ?.code ?? '',
        kind: g.kind,
        value: g.value,
      })),
    );

    const gross = new Decimal(out.result.totals.subtotal_before_discount);
    const rows: DiscountRow[] = [];
    const applicationIds: string[] = [];
    const appIdByPromotion = new Map<string, string>();
    const couponIds = new Map<string, string>();

    for (const code of out.result.applied
      .map((a) => a.coupon_code)
      .filter((c): c is string => c !== null)) {
      const coupon = await this.coupons.findByCode(trx, code);

      if (coupon) couponIds.set(code, coupon.id);
    }

    for (const applied of out.result.applied) {
      if (applied.source !== 'promotion') continue;

      const [row] = await trx('prm_applications')
        .withSchema(APP)
        .insert({
          order_id: orderId,
          branch_id: out.branch_id,
          promotion_id: applied.promotion_id,
          promotion_code: applied.code,
          version_no: applied.version_no,
          promo_type: applied.promo_type,
          ruleset_version: out.ruleset_version,
          status: 'pending',
          total_discount: applied.total_discount,
          delivery_fee_discount: applied.delivery_fee_discount,
          free_item_value: applied.free_item_value,
          capped_amount: applied.capped_amount,
          applied_tier_no: applied.applied_tier_no,
          channel_code: out.channel,
          customer_id: out.customer_id,
          coupon_id: applied.coupon_code
            ? (couponIds.get(applied.coupon_code) ?? null)
            : null,
          order_gross: gross.toFixed(4),
          decision_trace_json: JSON.stringify(
            out.result.decision_trace.filter(
              (t) => t.promotion_id === applied.promotion_id,
            ),
          ),
          detail_json: JSON.stringify({
            margin_warning: applied.margin_warning,
          }),
          applied_by: input.userId ?? null,
          business_date: head.business_date,
        })
        .returning<{ id: string }[]>('id');

      applicationIds.push(row.id);
      appIdByPromotion.set(applied.promotion_id, row.id);

      if (applied.lines.length > 0) {
        await trx('prm_application_lines')
          .withSchema(APP)
          .insert(
            applied.lines.map((l) => ({
              application_id: row.id,
              order_line_id: l.line_key,
              line_key: l.line_key,
              line_no: l.line_no,
              unit_index: l.unit_index,
              discount_amount: l.discount,
              matched_role: l.matched_role,
              is_free_item: l.is_free_item,
            })),
          );
      }

      for (const alloc of out.result.line_allocations) {
        const part = alloc.by_promotion.find(
          (p) => p.promotion_id === applied.promotion_id,
        );

        if (part && new Decimal(part.amount).gt(0)) {
          rows.push({
            line_id: alloc.line_key,
            amount: part.amount,
            promotion_id: applied.promotion_id,
            promotion_code: applied.code,
            name_ar: applied.name_ar,
            source: 'promotion',
            kind: 'amount',
          });
        }
      }
    }

    /*
     * FR-PRM-010: a free gift the customer does not have in the cart is not a
     * discount; the engine only suggests it. Here it becomes a pending application (so
     * limits, budget, coupons and the reversal treat it like any promotion) and a
     * GiftWant that POS turns into a real order line.
     */
    const giftWants: GiftWant[] = [];
    const wanted = out.result.suggested_lines.filter(
      (l) => l.reason === 'free_gift',
    );

    if (wanted.length > 0) {
      const metas = await trx('prm_promotions')
        .withSchema(APP)
        .whereIn('id', [...new Set(wanted.map((l) => l.promotion_id))])
        .select<
          { id: string; code: string; version_no: number; promo_type: string }[]
        >('id', 'code', 'version_no', 'promo_type');

      for (const meta of metas) {
        const mine = wanted.filter((l) => l.promotion_id === meta.id);
        const merged = new Map<string, GiftWant>();

        for (const l of mine) {
          const have = merged.get(l.item_id);

          merged.set(l.item_id, {
            promotion_id: meta.id,
            promotion_code: meta.code,
            item_id: l.item_id,
            quantity: (have?.quantity ?? 0) + l.quantity,
            unit_price: l.unit_price,
          });
        }

        giftWants.push(...merged.values());

        if (out.result.applied.some((a) => a.promotion_id === meta.id))
          continue;

        const value = [...merged.values()].reduce(
          (sum, g) => sum.plus(new Decimal(g.unit_price).times(g.quantity)),
          new Decimal(0),
        );
        const [gift] = await trx('prm_applications')
          .withSchema(APP)
          .insert({
            order_id: orderId,
            branch_id: out.branch_id,
            promotion_id: meta.id,
            promotion_code: meta.code,
            version_no: meta.version_no,
            promo_type: meta.promo_type,
            ruleset_version: out.ruleset_version,
            status: 'pending',
            total_discount: '0',
            delivery_fee_discount: '0',
            free_item_value: value.toFixed(4),
            capped_amount: '0',
            applied_tier_no: null,
            channel_code: out.channel,
            customer_id: out.customer_id,
            coupon_id: null,
            order_gross: gross.toFixed(4),
            decision_trace_json: JSON.stringify(
              out.result.decision_trace.filter(
                (t) => t.promotion_id === meta.id,
              ),
            ),
            detail_json: JSON.stringify({ free_gift_line: true }),
            applied_by: input.userId ?? null,
            business_date: head.business_date,
          })
          .returning<{ id: string }[]>('id');

        applicationIds.push(gift.id);
      }
    }

    for (const breach of out.result.margin_breaches) {
      await trx('prm_margin_breaches').withSchema(APP).insert({
        order_id: orderId,
        promotion_id: breach.promotion_id,
        menu_item_id: breach.item_id,
        expected_margin: breach.expected_margin,
        min_margin_percent: breach.min_margin_percent,
        breach_action: breach.breach_action,
      });
    }

    return {
      ...out,
      application_ids: applicationIds,
      /* B21: the same flat shape as evaluate, with the stored application id */
      applications: out.result.applied
        .filter((a) => a.source === 'promotion')
        .map((a) => ({
          id: appIdByPromotion.get(a.promotion_id) ?? null,
          promotion_id: a.promotion_id,
          promotion_code: a.code,
          promotion_name: a.name_ar,
          coupon_code: a.coupon_code,
          discount_amount: a.total_discount,
          line_ids: [...new Set(a.lines.map((l) => l.line_key))],
          status: 'pending',
        })),
      total_discount: out.result.totals.total_promo_discount,
      hints: out.result.hints,
      gift_wants: giftWants,
      discount_rows: rows,
      vip: out.result.vip,
    };
  }

  /* ----------------------------- commit ----------------------------- */

  private async bumpCounter(
    trx: Knex.Transaction,
    code: string,
    key: string,
    amount: string,
    countLimit: number | null,
    amountLimit: string | null,
  ): Promise<boolean> {
    if (
      (countLimit !== null && countLimit < 1) ||
      (amountLimit !== null && new Decimal(amount).gt(amountLimit))
    ) {
      return false;
    }

    const res: { rows: unknown[] } = await trx.raw(
      `INSERT INTO ${APP}.prm_usage_counters AS c (promotion_code, scope_key, used_count, used_amount)
       VALUES (?, ?, 1, ?::numeric)
       ON CONFLICT (promotion_code, scope_key) DO UPDATE
          SET used_count = c.used_count + 1,
              used_amount = c.used_amount + EXCLUDED.used_amount,
              updated_at = now()
        WHERE (?::int IS NULL OR c.used_count + 1 <= ?::int)
          AND (?::numeric IS NULL OR c.used_amount + EXCLUDED.used_amount <= ?::numeric)
       RETURNING used_count`,
      [code, key, amount, countLimit, countLimit, amountLimit, amountLimit],
    );

    return res.rows.length > 0;
  }

  private async raiseAlert(
    trx: Knex.Transaction,
    promotionId: string,
    code: string,
    branchId: string | null,
    type: string,
    message: string,
  ): Promise<void> {
    await trx('prm_alerts').withSchema(APP).insert({
      promotion_id: promotionId,
      promotion_code: code,
      branch_id: branchId,
      alert_type: type,
      message,
    });
  }

  /*
   * Final posting of the order: counters move atomically, coupons are
   * redeemed, the budget ledger is written and the applications become
   * immutable. Idempotent per order.
   */
  async commitOrder(
    trx: Knex.Transaction,
    orderId: string,
    input: { userId?: string | null; offline?: boolean } = {},
  ) {
    const pending = await trx('prm_applications')
      .withSchema(APP)
      .where({ order_id: orderId, status: 'pending' })
      .orderBy('promotion_code')
      .orderBy('id')
      .forUpdate()
      .select<ApplicationRow[]>('*');

    await commitGrants(trx, orderId);

    if (pending.length === 0)
      return { committed: 0, coupons_redeemed: 0, variances: 0 };

    let variances = 0;
    let redeemed = 0;
    const seenCoupons = new Set<string>();

    for (const app of pending) {
      const snapshot = await trx('prm_promotions')
        .withSchema(APP)
        .where({ id: app.promotion_id })
        .select<{ ruleset_snapshot: PromoDef | null; id: string }[]>(
          'id',
          'ruleset_snapshot',
        )
        .first();
      const def = snapshot?.ruleset_snapshot ?? null;
      const scopes = def
        ? limitScopes(
            def.limits,
            app.customer_id,
            app.branch_id,
            app.business_date,
          ).sort((a, b) => (a.key < b.key ? -1 : 1))
        : [];
      let blocked = false;

      for (const scope of scopes) {
        const ok = await this.bumpCounter(
          trx,
          app.promotion_code,
          scope.key,
          app.total_discount,
          scope.limit.count,
          scope.limit.amount ? scope.limit.amount.toFixed(4) : null,
        );

        if (!ok) {
          blocked = true;
          break;
        }
      }

      if (blocked) {
        if (!(input.offline || app.applied_offline)) {
          throw conflict(
            'PRM_LIMIT_REACHED',
            `The limit of promotion ${app.promotion_code} was reached.`,
          );
        }

        await trx('prm_offline_variances').withSchema(APP).insert({
          branch_id: app.branch_id,
          order_id: orderId,
          promotion_id: app.promotion_id,
          variance_type: 'budget_exhausted',
          expected_discount: '0',
          applied_discount: app.total_discount,
          delta_amount: app.total_discount,
        });
        variances += 1;
      }

      if (app.coupon_id && !seenCoupons.has(app.coupon_id)) {
        seenCoupons.add(app.coupon_id);

        const coupon = await trx('prm_coupons')
          .withSchema(APP)
          .where({ id: app.coupon_id })
          .select<Pick<CouponRow, 'code'>[]>('code')
          .first();

        if (coupon) {
          const res = await this.coupons.redeem(trx, {
            code: coupon.code,
            orderId,
            customerId: app.customer_id,
            userId: input.userId ?? null,
            idempotencyKey: `order:${orderId}:coupon:${app.coupon_id}`,
          });

          if (!res.repeated) redeemed += 1;
        }
      }

      await trx('prm_budget_ledger').withSchema(APP).insert({
        promotion_id: app.promotion_id,
        promotion_code: app.promotion_code,
        application_id: app.id,
        delta_amount: app.total_discount,
        reason: 'commit',
      });
      await trx('prm_applications')
        .withSchema(APP)
        .where({ id: app.id })
        .update({ status: 'committed', committed_at: trx.fn.now() });

      if (def) await this.afterCommit(trx, app, def);
    }

    return { committed: pending.length, coupons_redeemed: redeemed, variances };
  }

  /* 80% warning and auto-pause when the promotion is used up (BR-PRM-09) */
  private async afterCommit(
    trx: Knex.Transaction,
    app: ApplicationRow,
    def: PromoDef,
  ): Promise<void> {
    const total = limitScopes(def.limits, null, '', '').find(
      (s) => s.key === 'total',
    );

    if (!total) return;

    const counter = await trx('prm_usage_counters')
      .withSchema(APP)
      .where({ promotion_code: def.code, scope_key: 'total' })
      .select<{ used_count: number; used_amount: string }[]>(
        'used_count',
        'used_amount',
      )
      .first();

    if (!counter) return;

    const count = total.limit.count;
    const amount = total.limit.amount;
    const share = Math.max(
      count !== null && count > 0 ? counter.used_count / count : 0,
      amount && amount.gt(0)
        ? new Decimal(counter.used_amount).div(amount).toNumber()
        : 0,
    );

    if (share >= 1) {
      const paused = await trx('prm_promotions')
        .withSchema(APP)
        .where({ id: app.promotion_id, status: 'active' })
        .update({
          status: 'paused',
          pause_reason: 'limit_reached',
          paused_at: trx.fn.now(),
        });

      if (paused > 0) {
        await this.compiler.bumpRuleset(trx);
        await this.raiseAlert(
          trx,
          app.promotion_id,
          def.code,
          null,
          'limit_reached',
          `${def.code} reached its limit and was paused.`,
        );
      }
    } else if (share >= 0.8) {
      const exists = await trx('prm_alerts')
        .withSchema(APP)
        .where({ promotion_code: def.code, alert_type: 'limit_80' })
        .whereNull('acknowledged_at')
        .select<{ id: string }[]>('id')
        .first();

      if (!exists) {
        await this.raiseAlert(
          trx,
          app.promotion_id,
          def.code,
          null,
          'limit_80',
          `${def.code} has used 80% of its limit.`,
        );
      }
    }
  }

  /* ----------------------------- reverse ---------------------------- */

  /*
   * Void / refund / cancel of the whole order (BR-PRM-11): pending rows are
   * dropped; committed ones are marked reversed, a negative reversal row is
   * added, counters and the coupon are released. Nothing is deleted.
   */
  async reverse(
    trx: Knex.Transaction,
    orderId: string,
    reason: string,
    userId: string | null,
  ) {
    await trx('prm_applications')
      .withSchema(APP)
      .where({ order_id: orderId, status: 'pending' })
      .del();
    await reverseGrants(trx, orderId);

    const rows = await trx('prm_applications')
      .withSchema(APP)
      .where({ order_id: orderId, status: 'committed' })
      .forUpdate()
      .select<ApplicationRow[]>('*');

    for (const app of rows) {
      const snapshot = await trx('prm_promotions')
        .withSchema(APP)
        .where({ id: app.promotion_id })
        .select<{ ruleset_snapshot: PromoDef | null }[]>('ruleset_snapshot')
        .first();
      const def = snapshot?.ruleset_snapshot ?? null;
      const scopes = def
        ? limitScopes(
            def.limits,
            app.customer_id,
            app.branch_id,
            app.business_date,
          )
        : [];

      for (const scope of scopes) {
        await trx.raw(
          `UPDATE ${APP}.prm_usage_counters
              SET used_count = GREATEST(used_count - 1, 0),
                  used_amount = GREATEST(used_amount - ?::numeric, 0),
                  updated_at = now()
            WHERE promotion_code = ? AND scope_key = ?`,
          [app.total_discount, app.promotion_code, scope.key],
        );
      }

      await trx('prm_applications')
        .withSchema(APP)
        .where({ id: app.id })
        .update({
          status: 'reversed',
          reversed_at: trx.fn.now(),
          reversed_by: userId,
          reverse_reason: reason,
        });
      await trx.raw(
        `INSERT INTO ${APP}.prm_applications
           (order_id, branch_id, promotion_id, promotion_code, version_no, promo_type, ruleset_version,
            status, total_discount, delivery_fee_discount, free_item_value, capped_amount, channel_code,
            customer_id, coupon_id, order_gross, reversal_of_application_id, applied_by, reverse_reason,
            business_date, committed_at)
         SELECT order_id, branch_id, promotion_id, promotion_code, version_no, promo_type, ruleset_version,
                'reversal', -total_discount, -delivery_fee_discount, -free_item_value, 0, channel_code,
                customer_id, coupon_id, order_gross, id, ?, ?, business_date, now()
           FROM ${APP}.prm_applications WHERE id = ?`,
        [userId, reason, app.id],
      );
      await trx('prm_budget_ledger')
        .withSchema(APP)
        .insert({
          promotion_id: app.promotion_id,
          promotion_code: app.promotion_code,
          application_id: app.id,
          delta_amount: new Decimal(app.total_discount).neg().toFixed(4),
          reason: 'reverse',
        });
    }

    const released = await this.coupons.reverseRedemptions(
      trx,
      orderId,
      reason,
    );

    return { reversed: rows.length, coupons_released: released };
  }

  /* --------------------------- coupons API -------------------------- */

  async validateCoupon(
    db: Db,
    input: {
      code: string;
      branchId: string;
      channel?: string;
      customerId?: string | null;
      orderId?: string | null;
      lines?: CartLineInput[];
      reserve?: boolean;
    },
  ) {
    const now = new Date();
    const defs = await this.compiler.loadActive(db);
    const check = await this.checkCoupon(
      db,
      input.code,
      defs,
      input.customerId ?? null,
      input.orderId ?? null,
      now,
    );
    let preview: EvaluationResult | null = null;
    let reservedUntil: Date | null = null;

    if (
      check.valid &&
      (input.orderId || (input.lines && input.lines.length > 0))
    ) {
      const out = await this.evaluateOrder(db, {
        orderId: input.orderId,
        lines: input.lines,
        branchId: input.branchId,
        channel: input.channel,
        customerId: input.customerId,
        couponCodes: [input.code],
      });

      preview = out.result;
    }

    if (check.valid && input.reserve && input.orderId) {
      const coupon = await this.coupons.findByCode(db, input.code);
      const settings = await this.settings.get(db);

      if (coupon)
        reservedUntil = await this.coupons.reserve(
          db,
          coupon,
          input.orderId,
          settings.coupon_reserve_minutes,
        );
    }

    return {
      ...check,
      reserved_until: reservedUntil ? reservedUntil.toISOString() : null,
      /* B21: the discount this coupon adds to the order (null when no order/lines were sent or it is invalid) */
      discount_preview: preview ? preview.totals.total_promo_discount : null,
      preview,
    };
  }

  async redeemCoupon(
    trx: Knex.Transaction,
    input: {
      code: string;
      orderId: string;
      customerId: string | null;
      userId: string | null;
      idempotencyKey: string;
    },
  ) {
    const order = await trx('pos_orders')
      .withSchema(APP)
      .where({ id: input.orderId })
      .select<{ customer_id: string | null }[]>('customer_id')
      .first();

    if (!order)
      throw notFound('PRM_ORDER_NOT_FOUND', 'The order was not found.');

    const res = await this.coupons.redeem(trx, {
      ...input,
      customerId: input.customerId ?? order.customer_id,
    });

    return {
      redemption_id: res.redemption.id,
      coupon_id: res.coupon.id,
      remaining:
        res.coupon.max_redemptions === null
          ? null
          : res.coupon.max_redemptions - res.coupon.redemption_count,
      repeated: res.repeated,
    };
  }

  /* ------------------------ manual discount guard -------------------- */

  async discountCapacity(db: Db, orderId: string) {
    const settings = await this.settings.get(db);
    const lines = await db('pos_order_lines')
      .withSchema(APP)
      .where({ order_id: orderId, status: 'active' })
      .select<{ total: string | null }[]>(
        db.raw('SUM((unit_price + modifiers_total) * quantity)::text AS total'),
      )
      .first();
    const used = await db('pos_order_discounts')
      .withSchema(APP)
      .where({ order_id: orderId, status: 'active' })
      .select<{ total: string | null }[]>(db.raw('SUM(amount)::text AS total'))
      .first();
    const pending = await db('prm_applications')
      .withSchema(APP)
      .where({ order_id: orderId })
      .whereIn('status', ['pending', 'committed'])
      .select<{ id: string }[]>('id')
      .first();
    const gross = new Decimal(lines?.total ?? 0);
    const spent = new Decimal(used?.total ?? 0);
    let cap: Decimal | null = null;

    if (settings.max_total_discount_percent !== null) {
      cap = gross.times(settings.max_total_discount_percent).div(100);
    }

    if (settings.max_total_discount_amount !== null) {
      const byAmount = new Decimal(settings.max_total_discount_amount);

      cap = cap ? Decimal.min(cap, byAmount) : byAmount;
    }

    const remaining = cap
      ? Decimal.max(cap.minus(spent), new Decimal(0))
      : null;

    return {
      order_gross: money4(gross),
      cap_amount: cap ? money4(cap) : null,
      discount_used: money4(spent),
      remaining: remaining ? money4(remaining) : null,
      manual_discount_mode: settings.manual_discount_mode,
      has_promotions: pending !== undefined,
    };
  }

  /* POS calls this before adding a manual discount; throws when it is not allowed */
  async assertManualDiscountAllowed(
    db: Db,
    orderId: string,
    requestedAmount: string,
  ) {
    const cap = await this.discountCapacity(db, orderId);

    if (
      cap.has_promotions &&
      cap.manual_discount_mode === 'block_manual_when_promo'
    ) {
      throw unprocessable(
        'PRM_MANUAL_DISCOUNT_BLOCKED',
        'A manual discount cannot be added while a promotion is applied to this order.',
      );
    }

    if (
      cap.remaining !== null &&
      new Decimal(requestedAmount).gt(cap.remaining)
    ) {
      throw unprocessable(
        'PRM_DISCOUNT_CAP_EXCEEDED',
        `The total discount on this order cannot exceed ${cap.cap_amount ?? ''}.`,
      );
    }

    return {
      allowed: true,
      requires_approval:
        cap.has_promotions &&
        cap.manual_discount_mode === 'allow_with_approval',
      remaining: cap.remaining,
    };
  }

  /* ----------------------------- device sync ------------------------- */

  async sync(branchId: string) {
    const db = this.db();
    const defs = (await this.compiler.loadActive(db)).filter(
      (d) =>
        !d.excluded_branch_ids.includes(branchId) &&
        (d.all_branches || d.branch_ids.includes(branchId)),
    );
    const settings = await this.settings.get(db);

    return {
      ruleset_version: await this.compiler.currentRulesetVersion(db),
      generated_at: new Date().toISOString(),
      settings: this.settings.engineSettings(settings),
      promotions: defs,
    };
  }
}
