import Decimal from 'decimal.js';

import { evaluateCondition } from './conditions';
import type { ConditionEnv } from './conditions';
import type {
  AppliedPromotion,
  AppliedUnit,
  BenefitDef,
  ConflictResolution,
  CustomerScopeDef,
  EngineCart,
  EngineContext,
  EngineHint,
  EvaluationResult,
  ExclusivityMode,
  ItemTarget,
  LimitDef,
  LineAllocation,
  MarginBreach,
  PointsGrant,
  PromoDef,
  SuggestedLine,
  TraceEntry,
  VipDecision,
} from './engine.types';
import {
  allocate,
  maxDecimal,
  minDecimal,
  money4,
  roundMoney,
  ZERO,
} from './money';
import { inWindow, localTime } from './time.util';

/* units cut from one line (a line of quantity 600 stays one whole unit) */
const MAX_UNITS_PER_LINE = 500;
const MAX_BOGO_REPEATS = 10000;

export interface Unit {
  id: string;
  line_key: string;
  line_no: number;
  unit_index: number | null;
  item_id: string;
  category_ids: string[];
  price: Decimal;
  qty: Decimal;
}

export interface Outcome {
  unit_discounts: Map<string, Decimal>;
  roles: Map<string, AppliedUnit['matched_role']>;
  free_units: Set<string>;
  claimed: Set<string>;
  delivery_discount: Decimal;
  points: PointsGrant[];
  suggested: SuggestedLine[];
  hints: EngineHint[];
  tier_no: number | null;
}

export interface Run {
  units: Unit[];
  unitById: Map<string, Unit>;
  env: ConditionEnv;
  ctx: EngineContext;
  scale: number;
  gross: Decimal;
  fee: Decimal;
}

export interface Work {
  remaining: Map<string, Decimal>;
  outcome: Outcome;
  fee_left: Decimal;
}

export interface Candidate {
  id: string;
  code: string;
  def: PromoDef | null;
  is_vip: boolean;
  vip_stackable: boolean;
  cls: number;
  priority: number;
  exclusivity: ExclusivityMode;
  group: string | null;
  total: Decimal;
  lines: Set<string>;
  created_at: string;
  conflicts: Map<string, ConflictResolution>;
}

function newOutcome(): Outcome {
  return {
    unit_discounts: new Map(),
    roles: new Map(),
    free_units: new Set(),
    claimed: new Set(),
    delivery_discount: new Decimal(0),
    points: [],
    suggested: [],
    hints: [],
    tier_no: null,
  };
}

function outcomeTotal(outcome: Outcome): Decimal {
  let total = new Decimal(0);

  for (const value of outcome.unit_discounts.values())
    total = total.plus(value);

  return total.plus(outcome.delivery_discount);
}

function itemsTotal(outcome: Outcome): Decimal {
  let total = new Decimal(0);

  for (const value of outcome.unit_discounts.values())
    total = total.plus(value);

  return total;
}

function byPriceDesc(a: Unit, b: Unit): number {
  const diff = b.price.comparedTo(a.price);

  if (diff !== 0) return diff;
  if (a.line_no !== b.line_no) return a.line_no - b.line_no;

  return (a.unit_index ?? 0) - (b.unit_index ?? 0);
}

function byPriceAsc(a: Unit, b: Unit): number {
  const diff = a.price.comparedTo(b.price);

  if (diff !== 0) return diff;
  if (a.line_no !== b.line_no) return a.line_no - b.line_no;

  return (a.unit_index ?? 0) - (b.unit_index ?? 0);
}

function matchTarget(
  unit: Unit,
  target: ItemTarget | null | undefined,
): boolean {
  if (!target) return true;

  const items = target.item_ids ?? [];
  const categories = target.category_ids ?? [];

  if (items.length === 0 && categories.length === 0) return true;

  return (
    items.includes(unit.item_id) ||
    unit.category_ids.some((c) => categories.includes(c))
  );
}

/* ------------------------------ build ------------------------------ */

function buildUnits(cart: EngineCart, scale: number): Unit[] {
  const units: Unit[] = [];

  for (const line of cart.lines) {
    const qty = new Decimal(line.quantity);
    const price = roundMoney(new Decimal(line.unit_price), scale);

    if (qty.lte(0)) continue;

    if (qty.isInteger() && qty.lte(MAX_UNITS_PER_LINE)) {
      const count = qty.toNumber();

      for (let i = 1; i <= count; i += 1) {
        units.push({
          id: `${line.key}#${i}`,
          line_key: line.key,
          line_no: line.line_no,
          unit_index: i,
          item_id: line.item_id,
          category_ids: line.category_ids,
          price,
          qty: new Decimal(1),
        });
      }
    } else {
      units.push({
        id: `${line.key}#w`,
        line_key: line.key,
        line_no: line.line_no,
        unit_index: null,
        item_id: line.item_id,
        category_ids: line.category_ids,
        price: roundMoney(price.times(qty), scale),
        qty,
      });
    }
  }

  return units;
}

function buildEnv(
  cart: EngineCart,
  ctx: EngineContext,
  gross: Decimal,
): ConditionEnv {
  const qtyByItem = new Map<string, Decimal>();
  const qtyByCategory = new Map<string, Decimal>();
  let count = new Decimal(0);

  for (const line of cart.lines) {
    const qty = new Decimal(line.quantity);

    count = count.plus(qty);
    qtyByItem.set(
      line.item_id,
      (qtyByItem.get(line.item_id) ?? ZERO).plus(qty),
    );

    for (const category of line.category_ids) {
      qtyByCategory.set(
        category,
        (qtyByCategory.get(category) ?? ZERO).plus(qty),
      );
    }
  }

  const local = localTime(ctx.now, ctx.branch_timezone);

  if (ctx.business_date) local.date = ctx.business_date;

  return {
    cart_subtotal: gross,
    item_count: count,
    qty_by_item: qtyByItem,
    qty_by_category: qtyByCategory,
    channel: ctx.channel,
    branch_id: ctx.branch_id,
    order_type: ctx.order_type,
    local,
    customer: ctx.customer,
    coupon_codes: ctx.coupon_matches.map((c) => c.code.toUpperCase()),
    payment_method: ctx.payment_method,
  };
}

/* --------------------------- eligibility --------------------------- */

function channelMatches(def: PromoDef, channel: string): boolean {
  if (def.all_channels) return true;
  if (def.channels.includes(channel)) return true;

  return (
    def.channels.includes('delivery') &&
    (channel === 'delivery_own' || channel === 'delivery_aggregator')
  );
}

function customerScopeMatches(
  scopes: CustomerScopeDef[],
  customer: NonNullable<EngineContext['customer']>,
): boolean {
  const groups = new Map<string, CustomerScopeDef[]>();

  for (const scope of scopes) {
    groups.set(scope.type, [...(groups.get(scope.type) ?? []), scope]);
  }

  for (const group of groups.values()) {
    const okAny = group.some((scope) => {
      const list = Array.isArray(scope.value)
        ? scope.value.map((v) => String(v))
        : [String(scope.value)];

      switch (scope.type) {
        case 'customer_segment':
          return (
            customer.segment_ids.some((s) => list.includes(s)) ||
            (customer.health_segment !== null &&
              list.includes(customer.health_segment))
          );
        case 'is_first_order':
          return customer.is_first_order === (scope.value !== false);
        case 'loyalty_tier':
          return (
            (customer.vip_tier_id !== null &&
              list.includes(customer.vip_tier_id)) ||
            (customer.vip_tier_code !== null &&
              list.includes(customer.vip_tier_code))
          );
        case 'has_birthday_within_days':
          return (
            customer.birthday_in_days !== null &&
            customer.birthday_in_days <= Number(scope.value)
          );
        case 'lifetime_spend_gte':
          return new Decimal(customer.lifetime_spend).gte(Number(scope.value));
        case 'specific_customer':
          return list.includes(customer.id);
        default:
          return false;
      }
    });

    if (!okAny) return false;
  }

  return true;
}

export interface ScopeLimit {
  count: number | null;
  amount: Decimal | null;
}

/* scope keys shared with the service that increments the counters */
export function limitScopes(
  limits: LimitDef[],
  customerId: string | null,
  branchId: string,
  businessDate: string,
): { key: string; limit: ScopeLimit; needs_customer: boolean }[] {
  const scopes = new Map<
    string,
    { limit: ScopeLimit; needs_customer: boolean }
  >();
  const touch = (key: string, needsCustomer: boolean): ScopeLimit => {
    const existing = scopes.get(key);

    if (existing) return existing.limit;

    const created = {
      limit: { count: null, amount: null } as ScopeLimit,
      needs_customer: needsCustomer,
    };

    scopes.set(key, created);

    return created.limit;
  };

  for (const limit of limits) {
    const value = new Decimal(limit.limit_value);

    switch (limit.limit_type) {
      case 'max_total_redemptions':
        touch('total', false).count = value.toNumber();
        break;
      case 'budget_amount':
      case 'max_total_discount_amount': {
        const scope = touch('total', false);

        scope.amount = scope.amount ? minDecimal(scope.amount, value) : value;
        break;
      }
      case 'max_redemptions_per_customer':
        touch(`c:${customerId ?? '-'}`, true).count = value.toNumber();
        break;
      case 'max_redemptions_per_customer_per_day':
        touch(`cd:${customerId ?? '-'}:${businessDate}`, true).count =
          value.toNumber();
        break;
      case 'max_redemptions_per_day':
        touch(`d:${businessDate}`, false).count = value.toNumber();
        break;
      case 'max_redemptions_per_branch':
        touch(`b:${branchId}`, false).count = value.toNumber();
        break;
      default:
        break;
    }
  }

  return [...scopes.entries()].map(([key, v]) => ({
    key,
    limit: v.limit,
    needs_customer: v.needs_customer,
  }));
}

function limitValue(
  def: PromoDef,
  type: LimitDef['limit_type'],
): Decimal | null {
  const found = def.limits.find((l) => l.limit_type === type);

  return found ? new Decimal(found.limit_value) : null;
}

export interface Rejection {
  reason: string;
  detail: string | null;
}

function checkEligibility(def: PromoDef, run: Run): Rejection | null {
  const { ctx, env } = run;

  if (!ctx.ignore_schedule) {
    if (def.status !== 'active')
      return { reason: 'NOT_ACTIVE', detail: def.status };

    const now = ctx.now.getTime();

    if (
      (def.valid_from && new Date(def.valid_from).getTime() > now) ||
      (def.valid_to && new Date(def.valid_to).getTime() < now)
    ) {
      return { reason: 'OUTSIDE_VALIDITY', detail: null };
    }
  }

  if (
    (!def.all_branches && !def.branch_ids.includes(ctx.branch_id)) ||
    def.excluded_branch_ids.includes(ctx.branch_id)
  ) {
    return { reason: 'BRANCH_NOT_IN_SCOPE', detail: null };
  }

  if (!channelMatches(def, ctx.channel)) {
    return { reason: 'CHANNEL_NOT_IN_SCOPE', detail: ctx.channel };
  }

  if (def.windows.length > 0) {
    const inside = def.windows.some((w) =>
      inWindow(env.local, w.day_of_week, w.start, w.end),
    );

    if (!inside) {
      return {
        reason: 'TIME_WINDOW_NOT_MATCHED',
        detail: def.windows
          .map((w) => `${w.day_of_week}:${w.start}-${w.end}`)
          .join(','),
      };
    }
  }

  if (def.excluded_dates.includes(env.local.date)) {
    return { reason: 'EXCLUDED_DATE', detail: env.local.date };
  }

  if (def.customer_scopes.length > 0) {
    if (!ctx.customer) return { reason: 'CUSTOMER_REQUIRED', detail: null };

    if (!customerScopeMatches(def.customer_scopes, ctx.customer)) {
      return { reason: 'CUSTOMER_SCOPE_NOT_MATCHED', detail: null };
    }
  }

  if (
    def.requires_coupon &&
    !ctx.coupon_matches.some((c) => c.promotion_id === def.id)
  ) {
    return { reason: 'COUPON_REQUIRED', detail: null };
  }

  const minAmount = limitValue(def, 'min_order_amount');
  const maxAmount = limitValue(def, 'max_order_amount');
  const minItems = limitValue(def, 'min_items_count');

  if (minAmount && run.gross.lt(minAmount)) {
    return { reason: 'MIN_ORDER_AMOUNT', detail: money4(minAmount) };
  }

  if (maxAmount && run.gross.gt(maxAmount)) {
    return { reason: 'MAX_ORDER_AMOUNT', detail: money4(maxAmount) };
  }

  if (minItems && env.item_count.lt(minItems)) {
    return { reason: 'MIN_ITEMS_COUNT', detail: minItems.toString() };
  }

  if (!ctx.ignore_usage) {
    const businessDate = env.local.date;
    const scopes = limitScopes(
      def.limits,
      ctx.customer ? ctx.customer.id : null,
      ctx.branch_id,
      businessDate,
    );
    const counters = ctx.counters[def.id] ?? {};

    for (const scope of scopes) {
      if (scope.needs_customer && !ctx.customer) {
        return {
          reason: 'CUSTOMER_REQUIRED',
          detail: 'usage limit per customer',
        };
      }

      const used = counters[scope.key];

      if (
        scope.limit.count !== null &&
        (used?.used_count ?? 0) >= scope.limit.count
      ) {
        return { reason: 'USAGE_LIMIT_REACHED', detail: scope.key };
      }

      if (
        scope.limit.amount &&
        new Decimal(used?.used_amount ?? 0).gte(scope.limit.amount)
      ) {
        return { reason: 'BUDGET_EXHAUSTED', detail: scope.key };
      }
    }
  }

  return null;
}

/* ----------------------------- benefits ---------------------------- */

function addDiscount(
  work: Work,
  unit: Unit,
  amount: Decimal,
  role: AppliedUnit['matched_role'],
  free: boolean,
): void {
  const left = work.remaining.get(unit.id) ?? new Decimal(0);
  const given = minDecimal(amount, left);

  if (given.lte(0)) return;

  work.remaining.set(unit.id, left.minus(given));
  work.outcome.unit_discounts.set(
    unit.id,
    (work.outcome.unit_discounts.get(unit.id) ?? new Decimal(0)).plus(given),
  );

  if (!work.outcome.roles.has(unit.id) || role === 'get') {
    work.outcome.roles.set(unit.id, role);
  }

  if (free) work.outcome.free_units.add(unit.id);
}

function remainingOf(work: Work, unit: Unit): Decimal {
  return work.remaining.get(unit.id) ?? new Decimal(0);
}

/* spreads a total over units by weights and records it */
function spread(
  run: Run,
  work: Work,
  units: Unit[],
  weights: Decimal[],
  total: Decimal,
  role: AppliedUnit['matched_role'],
  cap: string | null,
): void {
  let amount = roundMoney(total, run.scale);

  if (cap) amount = minDecimal(amount, new Decimal(cap));

  const parts = allocate(amount, weights, run.scale);

  units.forEach((unit, index) => {
    addDiscount(work, unit, parts[index], role, false);
  });
}

function eligibleUnits(
  run: Run,
  work: Work,
  blocked: Set<string>,
  target: ItemTarget | null | undefined,
): Unit[] {
  return run.units.filter(
    (u) =>
      !blocked.has(u.id) &&
      remainingOf(work, u).gt(0) &&
      matchTarget(u, target),
  );
}

function applyPercentage(
  run: Run,
  work: Work,
  blocked: Set<string>,
  benefit: BenefitDef,
  def: PromoDef,
  valueOverride: string | null,
  target: ItemTarget | null,
): void {
  const pct = new Decimal(valueOverride ?? benefit.value_numeric);
  const units = eligibleUnits(run, work, blocked, target);
  const raws = units.map((u) => {
    const left = remainingOf(work, u);
    const base =
      def.stack_basis === 'original' ? minDecimal(u.price, left) : left;

    return base.times(pct).div(100);
  });
  const sum = raws.reduce((acc, r) => acc.plus(r), new Decimal(0));

  spread(run, work, units, raws, sum, 'discount', benefit.max_discount_amount);
}

function applyAmount(
  run: Run,
  work: Work,
  blocked: Set<string>,
  benefit: BenefitDef,
  valueOverride: string | null,
  target: ItemTarget | null,
): void {
  const units = eligibleUnits(run, work, blocked, target);
  const weights = units.map((u) => remainingOf(work, u));
  const base = weights.reduce((acc, w) => acc.plus(w), new Decimal(0));
  const total = minDecimal(
    new Decimal(valueOverride ?? benefit.value_numeric),
    base,
  );

  spread(
    run,
    work,
    units,
    weights,
    total,
    'discount',
    benefit.max_discount_amount,
  );
}

function applyFixedPrice(
  run: Run,
  work: Work,
  blocked: Set<string>,
  benefit: BenefitDef,
): void {
  const fixed = new Decimal(benefit.value_numeric);
  const units = eligibleUnits(run, work, blocked, benefit.target_items).filter(
    (u) => u.price.gt(fixed),
  );
  const raws = units.map((u) =>
    minDecimal(u.price.minus(fixed), remainingOf(work, u)),
  );
  const sum = raws.reduce((acc, r) => acc.plus(r), new Decimal(0));

  spread(run, work, units, raws, sum, 'discount', benefit.max_discount_amount);
}

function applyDelivery(work: Work, benefit: BenefitDef): void {
  if (work.fee_left.lte(0)) return;

  const coveredText = benefit.params?.max_covered_fee ?? null;
  const covered = coveredText ? new Decimal(coveredText) : null;
  const discount = covered ? minDecimal(work.fee_left, covered) : work.fee_left;

  work.outcome.delivery_discount =
    work.outcome.delivery_discount.plus(discount);
  work.fee_left = work.fee_left.minus(discount);
}

function applyFreeItem(
  run: Run,
  work: Work,
  blocked: Set<string>,
  benefit: BenefitDef,
  promotionId: string,
): void {
  const want =
    benefit.params?.quantity ??
    Math.max(1, Math.round(Number(benefit.value_numeric)));
  const pct = new Decimal(benefit.params?.get_discount_percent ?? '100');
  const picked = eligibleUnits(run, work, blocked, benefit.target_items)
    .sort(byPriceAsc)
    .slice(0, want);

  for (const unit of picked) {
    const amount = roundMoney(
      remainingOf(work, unit).times(pct).div(100),
      run.scale,
    );

    addDiscount(work, unit, amount, 'get', pct.gte(100));
    work.outcome.claimed.add(unit.id);
  }

  const missing = want - picked.length;
  const itemId = (benefit.target_items?.item_ids ?? [])[0];

  if (missing > 0 && itemId) {
    const catalog = run.ctx.catalog[itemId];

    if (catalog) {
      work.outcome.suggested.push({
        promotion_id: promotionId,
        reason: 'free_gift',
        item_id: itemId,
        quantity: missing,
        unit_price: money4(new Decimal(catalog.base_price)),
      });
    }
  }
}

function applyBogo(
  run: Run,
  work: Work,
  blocked: Set<string>,
  benefit: BenefitDef,
  promotionId: string,
): void {
  const p = benefit.params ?? {};
  const buyQty = p.buy_qty ?? 1;
  const getQty = p.get_qty ?? 1;
  const pct = new Decimal(p.get_discount_percent ?? '100');
  const buyScope = p.buy_scope ?? null;
  const getScope = p.get_scope ?? buyScope;
  const selection = p.selection ?? 'cheapest';
  const maxRepeats = Math.min(
    p.max_repeats ?? benefit.max_applications_per_order,
    MAX_BOGO_REPEATS,
  );
  const pool = eligibleUnits(run, work, blocked, null);
  const buyPool = pool
    .filter((u) => matchTarget(u, buyScope))
    .sort(byPriceDesc);
  const used = new Set<string>();
  const gets: { unit: Unit; amount: Decimal }[] = [];

  for (let repeat = 0; repeat < maxRepeats; repeat += 1) {
    const buys = buyPool.filter((u) => !used.has(u.id)).slice(0, buyQty);

    if (buys.length < buyQty) break;

    for (const unit of buys) used.add(unit.id);

    let candidates = pool.filter(
      (u) => matchTarget(u, getScope) && !used.has(u.id),
    );

    if (selection === 'same_item') {
      candidates = candidates.filter((u) => u.item_id === buys[0].item_id);
    }

    candidates.sort(selection === 'most_expensive' ? byPriceDesc : byPriceAsc);

    if (candidates.length < getQty) {
      for (const unit of buys) used.delete(unit.id);
      break;
    }

    const chosen = candidates.slice(0, getQty);

    for (const unit of chosen) {
      used.add(unit.id);
      gets.push({
        unit,
        amount: roundMoney(
          remainingOf(work, unit).times(pct).div(100),
          run.scale,
        ),
      });
    }

    for (const unit of buys) work.outcome.roles.set(unit.id, 'buy');
  }

  if (gets.length === 0) return;

  const raw = gets.reduce((acc, g) => acc.plus(g.amount), new Decimal(0));
  const limited = benefit.max_discount_amount
    ? minDecimal(raw, new Decimal(benefit.max_discount_amount))
    : raw;
  const parts = allocate(
    limited,
    gets.map((g) => g.amount),
    run.scale,
  );

  gets.forEach((g, index) => {
    addDiscount(work, g.unit, parts[index], 'get', pct.gte(100));
  });

  for (const id of used) work.outcome.claimed.add(id);

  if (selection === 'customer_choice') {
    work.outcome.hints.push({
      promotion_id: promotionId,
      type: 'customer_choice',
      message: 'The free item can be chosen by the customer.',
      amount: null,
      item_id: null,
    });
  }
}

function applySecondItem(
  run: Run,
  work: Work,
  blocked: Set<string>,
  benefit: BenefitDef,
): void {
  const p = benefit.params ?? {};
  const groupSize = Math.max(2, p.group_size ?? 2);
  const discountedQty = Math.min(
    groupSize - 1,
    Math.max(1, p.discounted_qty_per_group ?? 1),
  );
  const pct = new Decimal(benefit.value_numeric || '50');
  const policy = p.policy ?? 'cheapest_matched';
  const matched = eligibleUnits(run, work, blocked, benefit.target_items).sort(
    byPriceDesc,
  );
  const maxGroups = benefit.max_applications_per_order;
  const picks: { unit: Unit; amount: Decimal }[] = [];
  const grouped: Unit[] = [];

  for (
    let start = 0, group = 0;
    start + groupSize <= matched.length && group < maxGroups;
    start += groupSize, group += 1
  ) {
    const slice = matched.slice(start, start + groupSize);
    const chosen =
      policy === 'cheapest_matched'
        ? slice.slice(slice.length - discountedQty)
        : slice.slice(0, discountedQty);

    grouped.push(...slice);

    for (const unit of chosen) {
      picks.push({
        unit,
        amount: roundMoney(
          remainingOf(work, unit).times(pct).div(100),
          run.scale,
        ),
      });
    }
  }

  if (picks.length === 0) return;

  const raw = picks.reduce((acc, g) => acc.plus(g.amount), new Decimal(0));
  const limited = benefit.max_discount_amount
    ? minDecimal(raw, new Decimal(benefit.max_discount_amount))
    : raw;
  const parts = allocate(
    limited,
    picks.map((g) => g.amount),
    run.scale,
  );

  picks.forEach((g, index) => {
    addDiscount(work, g.unit, parts[index], 'discount', false);
  });

  for (const unit of grouped) work.outcome.claimed.add(unit.id);
}

function applyCrossItem(
  run: Run,
  work: Work,
  blocked: Set<string>,
  benefit: BenefitDef,
  promotionId: string,
): void {
  const p = benefit.params ?? {};
  const minQty = Math.max(1, p.trigger_min_qty ?? 1);
  const grantQty = Math.max(1, p.grant_qty ?? 1);
  const pct = new Decimal(benefit.value_numeric || '100');
  const pool = eligibleUnits(run, work, blocked, null);
  const triggers = pool
    .filter((u) => matchTarget(u, p.trigger_scope ?? null))
    .sort(byPriceDesc);
  const maxRepeats = Math.min(
    benefit.max_applications_per_order,
    Math.floor(triggers.length / minQty),
  );
  const used = new Set<string>();
  const grants: { unit: Unit; amount: Decimal }[] = [];
  let missing = 0;

  for (let repeat = 0; repeat < maxRepeats; repeat += 1) {
    const chosenTriggers = triggers
      .filter((u) => !used.has(u.id))
      .slice(0, minQty);

    if (chosenTriggers.length < minQty) break;

    for (const unit of chosenTriggers) used.add(unit.id);

    const candidates = pool
      .filter((u) => matchTarget(u, p.grant_scope ?? null) && !used.has(u.id))
      .sort(byPriceAsc)
      .slice(0, grantQty);

    for (const unit of candidates) {
      used.add(unit.id);
      grants.push({
        unit,
        amount: roundMoney(
          remainingOf(work, unit).times(pct).div(100),
          run.scale,
        ),
      });
    }

    missing += grantQty - candidates.length;

    for (const unit of chosenTriggers) work.outcome.roles.set(unit.id, 'buy');
  }

  if (missing > 0) {
    const grantItem = (p.grant_scope?.item_ids ?? [])[0];
    const catalog = grantItem ? run.ctx.catalog[grantItem] : undefined;

    if (grantItem && catalog) {
      work.outcome.suggested.push({
        promotion_id: promotionId,
        reason: 'cross_item',
        item_id: grantItem,
        quantity: missing,
        unit_price: money4(new Decimal(catalog.base_price)),
      });
    }
  }

  const raw = grants.reduce((acc, g) => acc.plus(g.amount), new Decimal(0));
  const limited = benefit.max_discount_amount
    ? minDecimal(raw, new Decimal(benefit.max_discount_amount))
    : raw;
  const parts = allocate(
    limited,
    grants.map((g) => g.amount),
    run.scale,
  );

  grants.forEach((g, index) => {
    addDiscount(work, g.unit, parts[index], 'get', pct.gte(100));
  });

  if (grants.length > 0 || used.size > 0) {
    for (const id of used) work.outcome.claimed.add(id);
  }
}

function applyBenefit(
  def: PromoDef,
  benefit: BenefitDef,
  run: Run,
  work: Work,
  blocked: Set<string>,
): void {
  switch (benefit.benefit_type) {
    case 'percentage_discount':
      applyPercentage(
        run,
        work,
        blocked,
        benefit,
        def,
        null,
        benefit.target_items,
      );
      break;
    case 'fixed_amount_discount':
      applyAmount(run, work, blocked, benefit, null, benefit.target_items);
      break;
    case 'fixed_price':
      applyFixedPrice(run, work, blocked, benefit);
      break;
    case 'free_item':
      applyFreeItem(run, work, blocked, benefit, def.id);
      break;
    case 'free_delivery':
      applyDelivery(work, benefit);
      break;
    case 'points_multiplier':
    case 'bonus_points':
      work.outcome.points.push({
        promotion_id: def.id,
        kind: benefit.benefit_type,
        value: benefit.value_numeric,
      });
      break;
    case 'bogo':
      applyBogo(run, work, blocked, benefit, def.id);
      break;
    case 'cross_item':
      applyCrossItem(run, work, blocked, benefit, def.id);
      break;
    case 'second_item_discount':
      applySecondItem(run, work, blocked, benefit);
      break;
    default:
      break;
  }
}

function applyTiers(
  def: PromoDef,
  run: Run,
  work: Work,
  blocked: Set<string>,
): void {
  const tiers = [...def.tiers].sort((a, b) => a.tier_no - b.tier_no);

  if (tiers.length === 0) return;

  const eligible = def.params.eligible_items ?? null;
  const basisOf = (basis: string): Decimal =>
    basis === 'eligible_items_subtotal'
      ? run.units
          .filter((u) => matchTarget(u, eligible))
          .reduce((acc, u) => acc.plus(u.price), new Decimal(0))
      : run.gross;
  let reached: (typeof tiers)[number] | null = null;

  for (const tier of tiers) {
    if (basisOf(tier.basis).gte(tier.min_amount)) reached = tier;
  }

  const next = tiers.find((t) => !reached || t.tier_no > reached.tier_no);

  if (next) {
    const gap = new Decimal(next.min_amount).minus(basisOf(next.basis));
    const threshold = def.params.hint_threshold
      ? new Decimal(def.params.hint_threshold)
      : null;

    if (gap.gt(0) && (!threshold || gap.lte(threshold))) {
      work.outcome.hints.push({
        promotion_id: def.id,
        type: 'next_tier',
        message: `Add ${money4(gap)} to reach the next discount tier.`,
        amount: money4(gap),
        item_id: null,
      });
    }
  }

  if (!reached) return;

  work.outcome.tier_no = reached.tier_no;

  const synthetic: BenefitDef = {
    benefit_type: reached.benefit_type,
    scope: 'order',
    value_numeric: reached.value_numeric,
    max_discount_amount: null,
    max_applications_per_order: 1,
    target_items: eligible,
    params: null,
  };

  applyBenefit(def, synthetic, run, work, blocked);
}

function applySlots(
  def: PromoDef,
  run: Run,
  work: Work,
  blocked: Set<string>,
): void {
  const maxApplications = Math.max(1, def.params.max_applications ?? 1);
  const price = new Decimal(def.params.bundle_price ?? 0);
  const slots = [...def.slots].sort((a, b) => a.slot_no - b.slot_no);
  const used = new Set<string>();

  for (let application = 0; application < maxApplications; application += 1) {
    const chosen: { unit: Unit; upcharge: Decimal }[] = [];
    let missing = 0;
    let missingSlot: (typeof slots)[number] | null = null;
    let mandatoryMissing = false;

    for (const slot of slots) {
      const upcharges = new Map<string, Decimal>(
        slot.items.map((i) => [i.item_id, new Decimal(i.upcharge)]),
      );
      const pool = run.units
        .filter(
          (u) =>
            !blocked.has(u.id) &&
            !used.has(u.id) &&
            upcharges.has(u.item_id) &&
            remainingOf(work, u).gt(0) &&
            !chosen.some((c) => c.unit.id === u.id),
        )
        .sort(byPriceDesc);
      const taken = pool.slice(0, slot.required_qty);

      for (const unit of taken) {
        chosen.push({
          unit,
          upcharge: upcharges.get(unit.item_id) ?? new Decimal(0),
        });
      }

      if (taken.length < slot.required_qty) {
        if (slot.is_mandatory) {
          mandatoryMissing = true;
          missing += slot.required_qty - taken.length;
          missingSlot = slot;
        }
      }
    }

    if (mandatoryMissing || chosen.length === 0) {
      if (missing === 1 && missingSlot && def.promo_type === 'bundle') {
        const only =
          missingSlot.items.length === 1 ? missingSlot.items[0] : null;
        const catalog = only ? run.ctx.catalog[only.item_id] : undefined;

        if (only && catalog) {
          const present = chosen.reduce(
            (acc, c) => acc.plus(remainingOf(work, c.unit)),
            new Decimal(0),
          );
          const upcharges = chosen.reduce(
            (acc, c) => acc.plus(c.upcharge),
            new Decimal(0),
          );
          const saving = present
            .plus(catalog.base_price)
            .minus(price.plus(upcharges).plus(only.upcharge));

          if (saving.gt(0)) {
            work.outcome.hints.push({
              promotion_id: def.id,
              type: 'bundle_missing_item',
              message: `Add ${catalog.name} to complete the bundle and save ${money4(saving)}.`,
              amount: money4(saving),
              item_id: only.item_id,
            });
          }
        }
      }

      break;
    }

    const value = chosen.reduce(
      (acc, c) => acc.plus(remainingOf(work, c.unit)),
      new Decimal(0),
    );
    const target = chosen.reduce((acc, c) => acc.plus(c.upcharge), price);
    const discount = value.minus(target);

    if (discount.lte(0)) break;

    const parts = allocate(
      discount,
      chosen.map((c) => remainingOf(work, c.unit)),
      run.scale,
    );

    chosen.forEach((c, index) => {
      addDiscount(work, c.unit, parts[index], 'component', false);
      used.add(c.unit.id);
      work.outcome.claimed.add(c.unit.id);
    });
  }
}

function computeOutcome(
  def: PromoDef,
  run: Run,
  remaining: Map<string, Decimal>,
  blocked: Set<string>,
  feeLeft: Decimal,
): Outcome | null {
  const work: Work = {
    remaining: new Map(remaining),
    outcome: newOutcome(),
    fee_left: feeLeft,
  };

  if (def.promo_type === 'tiered_discount') {
    applyTiers(def, run, work, blocked);
  } else if (def.promo_type === 'bundle' || def.promo_type === 'combo') {
    applySlots(def, run, work, blocked);
  }

  /* rules: the ones whose conditions pass run their benefits in order */
  const rules = [...def.rules].sort(
    (a, b) => a.rule_priority - b.rule_priority,
  );
  let anyRulePassed = rules.length === 0;

  for (const rule of rules) {
    if (!evaluateCondition(rule.conditions, run.env).ok) continue;

    anyRulePassed = true;

    for (const benefit of rule.benefits) {
      applyBenefit(def, benefit, run, work, blocked);
    }
  }

  if (!anyRulePassed) return null;

  return work.outcome;
}

/* ------------------------------- VIP ------------------------------- */

function vipOutcome(
  run: Run,
  remaining: Map<string, Decimal>,
  policy: NonNullable<EngineContext['vip']>,
): Outcome {
  const work: Work = {
    remaining: new Map(remaining),
    outcome: newOutcome(),
    fee_left: ZERO,
  };
  const units = run.units.filter((u) => (remaining.get(u.id) ?? ZERO).gt(0));
  const weights = units.map((u) => remaining.get(u.id) ?? ZERO);
  const base = weights.reduce((acc, w) => acc.plus(w), new Decimal(0));
  let amount =
    policy.discount_type === 'percentage'
      ? base.times(policy.discount_value).div(100)
      : new Decimal(policy.discount_value);

  if (policy.max_discount_amount) {
    amount = minDecimal(amount, new Decimal(policy.max_discount_amount));
  }

  amount = minDecimal(roundMoney(amount, run.scale), base);

  const parts = allocate(amount, weights, run.scale);

  units.forEach((unit, index) => {
    addDiscount(work, unit, parts[index], 'discount', false);
  });

  return work.outcome;
}

/* ---------------------------- resolution --------------------------- */

function overlaps(a: Set<string>, b: Set<string>): boolean {
  for (const value of a) {
    if (b.has(value)) return true;
  }

  return false;
}

/* `a` is the earlier (higher precedence) one, `b` the later one */
function incompatibility(a: Candidate, b: Candidate): string | null {
  const vipPair = a.is_vip || b.is_vip;

  if (!vipPair) {
    if (
      a.exclusivity === 'exclusive_global' ||
      b.exclusivity === 'exclusive_global'
    ) {
      return 'BLOCKED_BY_EXCLUSIVE';
    }

    if (
      a.group !== null &&
      a.group === b.group &&
      (a.exclusivity === 'exclusive_in_group' ||
        b.exclusivity === 'exclusive_in_group')
    ) {
      return 'BLOCKED_BY_GROUP';
    }
  }

  if (a.conflicts.has(b.id) || b.conflicts.has(a.id))
    return 'BLOCKED_BY_CONFLICT';

  if (a.cls !== b.cls && overlaps(a.lines, b.lines)) {
    const hi = a.cls < b.cls ? a : b;
    const lo = hi === a ? b : a;
    const lowStackable = lo.is_vip
      ? lo.vip_stackable
      : lo.exclusivity === 'stackable';
    const highLenient = hi.is_vip && hi.vip_stackable;

    if (!lowStackable && !highLenient) {
      return hi.is_vip
        ? 'BLOCKED_BY_VIP'
        : lo.is_vip
          ? 'VIP_STEPPED_ASIDE'
          : 'BLOCKED_BY_PRECEDENCE';
    }
  }

  return null;
}

function candidateOrder(a: Candidate, b: Candidate): number {
  if (a.cls !== b.cls) return a.cls - b.cls;
  if (a.priority !== b.priority) return a.priority - b.priority;

  const diff = b.total.comparedTo(a.total);

  if (diff !== 0) return diff;
  if (a.created_at !== b.created_at)
    return a.created_at < b.created_at ? -1 : 1;

  return a.id < b.id ? -1 : 1;
}

function resolveGreedy(sorted: Candidate[], trace: TraceEntry[]): Candidate[] {
  const accepted: Candidate[] = [];

  for (const candidate of sorted) {
    let rejected = false;

    for (let i = 0; i < accepted.length; i += 1) {
      const other = accepted[i];
      const reason = incompatibility(other, candidate);

      if (!reason) continue;

      if (reason === 'BLOCKED_BY_CONFLICT') {
        const resolution =
          other.conflicts.get(candidate.id) ??
          candidate.conflicts.get(other.id);

        if (
          resolution === 'prefer_higher_value' &&
          candidate.total.gt(other.total)
        ) {
          trace.push({
            promotion_id: other.id,
            code: other.code,
            result: 'rejected',
            reason: 'CONFLICT_LOST',
            blocked_by: candidate.id,
            detail: null,
          });
          accepted.splice(i, 1);
          i -= 1;
          continue;
        }

        if (resolution === 'block_both') {
          trace.push({
            promotion_id: other.id,
            code: other.code,
            result: 'rejected',
            reason: 'BLOCKED_BY_CONFLICT',
            blocked_by: candidate.id,
            detail: 'block_both',
          });
          accepted.splice(i, 1);
        }
      }

      trace.push({
        promotion_id: candidate.id,
        code: candidate.code,
        result: 'rejected',
        reason,
        blocked_by: other.id,
        detail: null,
      });
      rejected = true;
      break;
    }

    if (!rejected) accepted.push(candidate);
  }

  return accepted;
}

function resolveBest(sorted: Candidate[], cap: number): Candidate[] | null {
  let count = 0;
  let overflow = false;
  let best: Candidate[] = [];
  let bestTotal = new Decimal(-1);
  const chosen: Candidate[] = [];

  const dfs = (index: number, total: Decimal): void => {
    if (overflow) return;

    if (index === sorted.length) {
      count += 1;

      if (count > cap) {
        overflow = true;

        return;
      }

      if (total.gt(bestTotal)) {
        bestTotal = total;
        best = [...chosen];
      }

      return;
    }

    const candidate = sorted[index];

    if (chosen.every((other) => incompatibility(other, candidate) === null)) {
      chosen.push(candidate);
      dfs(index + 1, total.plus(candidate.total));
      chosen.pop();
    }

    dfs(index + 1, total);
  };

  dfs(0, new Decimal(0));

  return overflow ? null : best;
}

/* ------------------------------ margin ----------------------------- */

function marginAction(
  run: Run,
  outcome: Outcome,
  remainingAfter: Map<string, Decimal>,
): {
  action: 'block' | 'warn' | 'require_approval';
  breaches: Omit<MarginBreach, 'promotion_id'>[];
} | null {
  if (run.ctx.margin_policies.length === 0) return null;

  const byItem = new Map<
    string,
    { net: Decimal; qty: Decimal; categories: string[] }
  >();

  for (const unitId of outcome.unit_discounts.keys()) {
    const unit = run.unitById.get(unitId);

    if (!unit) continue;

    const entry = byItem.get(unit.item_id) ?? {
      net: new Decimal(0),
      qty: new Decimal(0),
      categories: unit.category_ids,
    };

    entry.net = entry.net.plus(remainingAfter.get(unitId) ?? 0);
    entry.qty = entry.qty.plus(unit.qty);
    byItem.set(unit.item_id, entry);
  }

  const breaches: Omit<MarginBreach, 'promotion_id'>[] = [];
  let strongest: 'block' | 'warn' | 'require_approval' | null = null;
  const rank = { warn: 0, require_approval: 1, block: 2 } as const;

  for (const [itemId, entry] of byItem) {
    const costText = run.ctx.item_costs[itemId];

    if (costText === undefined) continue;

    const policy =
      run.ctx.margin_policies.find(
        (p) => p.scope_type === 'item' && p.scope_ref_id === itemId,
      ) ??
      run.ctx.margin_policies.find(
        (p) =>
          p.scope_type === 'category' &&
          p.scope_ref_id !== null &&
          entry.categories.includes(p.scope_ref_id),
      ) ??
      run.ctx.margin_policies.find((p) => p.scope_type === 'tenant');

    if (!policy) continue;

    const cost = new Decimal(costText).times(entry.qty);
    const margin = entry.net.gt(0)
      ? entry.net.minus(cost).div(entry.net).times(100)
      : new Decimal(-100);

    if (margin.lt(policy.min_margin_percent)) {
      breaches.push({
        item_id: itemId,
        expected_margin: margin.toFixed(4),
        min_margin_percent: new Decimal(policy.min_margin_percent).toFixed(4),
        breach_action: policy.breach_action,
      });

      if (strongest === null || rank[policy.breach_action] > rank[strongest]) {
        strongest = policy.breach_action;
      }
    }
  }

  return strongest ? { action: strongest, breaches } : null;
}

/* ------------------------------ capping ---------------------------- */

function trimOutcome(
  outcome: Outcome,
  amount: Decimal,
  scale: number,
): Decimal {
  const ids = [...outcome.unit_discounts.keys()];
  const weights = ids.map((id) => outcome.unit_discounts.get(id) ?? ZERO);
  const total = weights.reduce((acc, w) => acc.plus(w), new Decimal(0));
  const cut = minDecimal(amount, total);

  if (cut.lte(0)) return new Decimal(0);

  const parts = allocate(cut, weights, scale);

  ids.forEach((id, index) => {
    const left = (outcome.unit_discounts.get(id) ?? ZERO).minus(parts[index]);

    if (left.lte(0)) {
      outcome.unit_discounts.delete(id);
      outcome.free_units.delete(id);
    } else {
      outcome.unit_discounts.set(id, left);
      outcome.free_units.delete(id);
    }
  });

  return cut;
}

/* ------------------------------ main ------------------------------- */

export interface Accepted {
  candidate: Candidate;
  outcome: Outcome;
  capped: Decimal;
  margin_warning: boolean;
  coupon_code: string | null;
}

export function evaluateCart(
  promotions: PromoDef[],
  cart: EngineCart,
  ctx: EngineContext,
): EvaluationResult {
  const scale = ctx.settings.currency_scale;
  const units = buildUnits(cart, scale);
  const gross = units.reduce((acc, u) => acc.plus(u.price), new Decimal(0));
  const env = buildEnv(cart, ctx, gross);
  const run: Run = {
    units,
    unitById: new Map(units.map((u) => [u.id, u])),
    env,
    ctx,
    scale,
    gross,
    fee: new Decimal(cart.delivery_fee || '0'),
  };
  const fresh = new Map(units.map((u) => [u.id, u.price]));
  const trace: TraceEntry[] = [];
  const candidates: Candidate[] = [];
  const defById = new Map<string, PromoDef>();

  for (const def of [...promotions].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    defById.set(def.id, def);

    const rejection = checkEligibility(def, run);

    if (rejection) {
      trace.push({
        promotion_id: def.id,
        code: def.code,
        result: 'rejected',
        reason: rejection.reason,
        blocked_by: null,
        detail: rejection.detail,
      });
      continue;
    }

    const outcome = computeOutcome(def, run, fresh, new Set(), run.fee);

    if (!outcome) {
      trace.push({
        promotion_id: def.id,
        code: def.code,
        result: 'rejected',
        reason: 'CONDITIONS_NOT_MET',
        blocked_by: null,
        detail: null,
      });
      continue;
    }

    const total = outcomeTotal(outcome);

    if (
      total.lte(0) &&
      outcome.points.length === 0 &&
      outcome.suggested.length === 0 &&
      outcome.hints.length === 0
    ) {
      trace.push({
        promotion_id: def.id,
        code: def.code,
        result: 'rejected',
        reason: 'NO_BENEFIT',
        blocked_by: null,
        detail: null,
      });
      continue;
    }

    if (total.lte(0) && outcome.points.length === 0) {
      /* a hint or suggestion only: surfaced, never applied */
      trace.push({
        promotion_id: def.id,
        code: def.code,
        result: 'rejected',
        reason: 'NO_BENEFIT',
        blocked_by: null,
        detail: 'hint_only',
      });
      candidates.push({
        id: def.id,
        code: def.code,
        def,
        is_vip: false,
        vip_stackable: false,
        cls: -1,
        priority: 0,
        exclusivity: 'stackable',
        group: null,
        total: new Decimal(0),
        lines: new Set(),
        created_at: def.created_at,
        conflicts: new Map(),
      });
      continue;
    }

    const lines = new Set<string>();

    for (const unitId of outcome.unit_discounts.keys()) {
      const unit = run.unitById.get(unitId);

      if (unit) lines.add(unit.line_key);
    }

    candidates.push({
      id: def.id,
      code: def.code,
      def,
      is_vip: false,
      vip_stackable: false,
      cls: def.customer_scopes.length > 0 ? 1 : 2,
      priority: def.priority,
      exclusivity: def.exclusivity,
      group: def.stacking_group_code,
      total,
      lines,
      created_at: def.created_at,
      conflicts: new Map(
        def.conflicts.map((c) => [c.promotion_id, c.resolution]),
      ),
    });
  }

  /* hint-only candidates carry cls -1: they only feed hints, never apply */
  const hintOnly = candidates.filter((c) => c.cls === -1);
  const real = candidates.filter((c) => c.cls !== -1);
  let vipCandidate: Candidate | null = null;
  let vipSuppressedReason: string | null = null;

  if (ctx.vip) {
    const outcome = vipOutcome(run, fresh, ctx.vip);
    const total = outcomeTotal(outcome);

    if (total.gt(0)) {
      const lines = new Set<string>();

      for (const unitId of outcome.unit_discounts.keys()) {
        const unit = run.unitById.get(unitId);

        if (unit) lines.add(unit.line_key);
      }

      vipCandidate = {
        id: `vip:${ctx.vip.tier_id}`,
        code: 'VIP_AUTO',
        def: null,
        is_vip: true,
        vip_stackable: ctx.vip.stackable,
        cls: ctx.settings.vip_precedence === 'canon' ? 0 : 3,
        priority: 0,
        exclusivity: 'stackable',
        group: null,
        total,
        lines,
        created_at: '0000',
        conflicts: new Map(),
      };
      real.push(vipCandidate);
    }
  }

  const sorted = [...real].sort(candidateOrder);
  let strategy: 'priority' | 'best_for_customer' = 'priority';
  let accepted: Candidate[];

  if (ctx.settings.stacking_mode === 'best_for_customer' && sorted.length > 1) {
    const best = resolveBest(sorted, ctx.settings.best_combo_cap);

    if (best) {
      strategy = 'best_for_customer';
      accepted = best;

      for (const candidate of sorted) {
        if (!best.includes(candidate)) {
          trace.push({
            promotion_id: candidate.id,
            code: candidate.code,
            result: 'rejected',
            reason: 'NOT_BEST_COMBINATION',
            blocked_by: null,
            detail: null,
          });
        }
      }
    } else {
      trace.push({
        promotion_id: sorted[0].id,
        code: sorted[0].code,
        result: 'rejected',
        reason: 'TRACE_FALLBACK_PRIORITY',
        blocked_by: null,
        detail: `more than ${ctx.settings.best_combo_cap} combinations`,
      });
      accepted = resolveGreedy(sorted, trace);
    }
  } else {
    accepted = resolveGreedy(sorted, trace);
  }

  /* second pass: apply in order against what is left, claiming units */
  const remaining = new Map(fresh);
  const claimed = new Set<string>();
  let feeLeft = run.fee;
  const results: Accepted[] = [];
  const hints: EngineHint[] = [];
  const suggested: SuggestedLine[] = [];
  const points: PointsGrant[] = [];
  const marginBreaches: MarginBreach[] = [];
  let vipApplied: Accepted | null = null;

  for (const candidate of [...accepted].sort(candidateOrder)) {
    let outcome: Outcome | null;

    if (candidate.is_vip && ctx.vip) {
      outcome = vipOutcome(run, remaining, ctx.vip);
    } else if (candidate.def) {
      outcome = computeOutcome(candidate.def, run, remaining, claimed, feeLeft);
    } else {
      outcome = null;
    }

    if (!outcome) {
      trace.push({
        promotion_id: candidate.id,
        code: candidate.code,
        result: 'rejected',
        reason: 'CONDITIONS_NOT_MET',
        blocked_by: null,
        detail: null,
      });
      continue;
    }

    let capped = new Decimal(0);

    /* a budget keeps the promotion inside what is left of it */
    if (candidate.def && !ctx.ignore_usage) {
      const scopes = limitScopes(
        candidate.def.limits,
        ctx.customer ? ctx.customer.id : null,
        ctx.branch_id,
        env.local.date,
      );
      const counters = ctx.counters[candidate.def.id] ?? {};

      for (const scope of scopes) {
        if (!scope.limit.amount) continue;

        const left = maxDecimal(
          scope.limit.amount.minus(counters[scope.key]?.used_amount ?? 0),
          new Decimal(0),
        );

        if (itemsTotal(outcome).gt(left)) {
          capped = capped.plus(
            trimOutcome(outcome, itemsTotal(outcome).minus(left), scale),
          );
        }
      }
    }

    const after = new Map(remaining);

    for (const [unitId, amount] of outcome.unit_discounts) {
      after.set(unitId, (after.get(unitId) ?? ZERO).minus(amount));
    }

    let marginWarning = false;
    const margin = candidate.def ? marginAction(run, outcome, after) : null;

    if (margin && candidate.def) {
      const defId = candidate.def.id;

      for (const breach of margin.breaches) {
        marginBreaches.push({ ...breach, promotion_id: defId });
      }

      if (
        margin.action === 'block' ||
        (margin.action === 'require_approval' && !ctx.margin_override_approved)
      ) {
        trace.push({
          promotion_id: candidate.id,
          code: candidate.code,
          result: 'rejected',
          reason:
            margin.action === 'block'
              ? 'MARGIN_BREACH_BLOCKED'
              : 'MARGIN_APPROVAL_REQUIRED',
          blocked_by: null,
          detail: null,
        });
        continue;
      }

      marginWarning = true;
    }

    const total = outcomeTotal(outcome);

    if (total.lte(0) && outcome.points.length === 0) {
      trace.push({
        promotion_id: candidate.id,
        code: candidate.code,
        result: 'rejected',
        reason: 'UNITS_CONSUMED',
        blocked_by: null,
        detail: null,
      });
      continue;
    }

    for (const [unitId, amount] of outcome.unit_discounts) {
      remaining.set(unitId, (remaining.get(unitId) ?? ZERO).minus(amount));
    }

    for (const id of outcome.claimed) claimed.add(id);

    feeLeft = feeLeft.minus(outcome.delivery_discount);

    const entry: Accepted = {
      candidate,
      outcome,
      capped,
      margin_warning: marginWarning,
      coupon_code:
        candidate.def && candidate.def.requires_coupon
          ? (ctx.coupon_matches.find((c) => c.promotion_id === candidate.id)
              ?.code ?? null)
          : null,
    };

    results.push(entry);

    if (candidate.is_vip) vipApplied = entry;

    hints.push(...outcome.hints);
    suggested.push(...outcome.suggested);
    points.push(...outcome.points);
  }

  /* hints from promotions that only produced a hint */
  for (const candidate of hintOnly) {
    if (!candidate.def) continue;

    const outcome = computeOutcome(
      candidate.def,
      run,
      fresh,
      new Set(),
      run.fee,
    );

    if (outcome) {
      hints.push(...outcome.hints);
      suggested.push(...outcome.suggested);
    }
  }

  /* the overall cap (BR-PRM-09 / BR-PRM-30): promos + VIP + manual together */
  let totalCapped = new Decimal(0);
  const {
    max_total_discount_percent: capPct,
    max_total_discount_amount: capAmt,
  } = ctx.settings;
  let limit: Decimal | null = null;

  if (capPct) limit = gross.times(capPct).div(100);
  if (capAmt)
    limit = limit
      ? minDecimal(limit, new Decimal(capAmt))
      : new Decimal(capAmt);

  if (limit) {
    const available = maxDecimal(
      limit.minus(ctx.manual_discount_total || '0'),
      new Decimal(0),
    );
    let autoTotal = results.reduce(
      (acc, r) => acc.plus(itemsTotal(r.outcome)),
      new Decimal(0),
    );

    for (
      let i = results.length - 1;
      i >= 0 && autoTotal.gt(available);
      i -= 1
    ) {
      const cut = trimOutcome(
        results[i].outcome,
        autoTotal.minus(available),
        scale,
      );

      if (cut.gt(0)) {
        results[i].capped = results[i].capped.plus(cut);
        totalCapped = totalCapped.plus(cut);
        autoTotal = autoTotal.minus(cut);
        trace.push({
          promotion_id: results[i].candidate.id,
          code: results[i].candidate.code,
          result: 'rejected',
          reason: 'CAP_REDUCED',
          blocked_by: null,
          detail: money4(cut),
        });
      }
    }
  }

  /* ----------------------------- assemble ---------------------------- */

  const unitTotals = new Map<string, Decimal>();
  const lineByPromo = new Map<string, Map<string, Decimal>>();
  const applied: AppliedPromotion[] = [];

  for (const r of results) {
    const lines: AppliedUnit[] = [];
    let free = new Decimal(0);

    for (const [unitId, amount] of r.outcome.unit_discounts) {
      const unit = run.unitById.get(unitId);

      if (!unit || amount.lte(0)) continue;

      const isFree = r.outcome.free_units.has(unitId);

      if (isFree) free = free.plus(amount);

      lines.push({
        line_key: unit.line_key,
        line_no: unit.line_no,
        unit_index: unit.unit_index,
        discount: money4(amount),
        matched_role: r.outcome.roles.get(unitId) ?? 'discount',
        is_free_item: isFree,
      });
      unitTotals.set(
        unit.line_key,
        (unitTotals.get(unit.line_key) ?? ZERO).plus(amount),
      );

      const perPromo =
        lineByPromo.get(unit.line_key) ?? new Map<string, Decimal>();

      perPromo.set(
        r.candidate.id,
        (perPromo.get(r.candidate.id) ?? ZERO).plus(amount),
      );
      lineByPromo.set(unit.line_key, perPromo);
    }

    lines.sort((a, b) =>
      a.line_no !== b.line_no
        ? a.line_no - b.line_no
        : (a.unit_index ?? 0) - (b.unit_index ?? 0),
    );

    const def = r.candidate.def;

    applied.push({
      promotion_id: def ? def.id : (ctx.vip?.tier_id ?? ''),
      version_no: def ? def.version_no : 0,
      code: r.candidate.code,
      name_ar: def ? def.name_ar : 'VIP',
      name_en: def ? def.name_en : 'VIP discount',
      promo_type: def ? def.promo_type : 'vip_auto',
      source: def ? 'promotion' : 'vip_auto',
      priority: r.candidate.priority,
      precedence_class: r.candidate.cls,
      total_discount: money4(itemsTotal(r.outcome)),
      delivery_fee_discount: money4(r.outcome.delivery_discount),
      free_item_value: money4(free),
      capped_amount: money4(r.capped),
      applied_tier_no: r.outcome.tier_no,
      coupon_code: r.coupon_code,
      lines,
      margin_warning: r.margin_warning,
    });

    trace.push({
      promotion_id: r.candidate.id,
      code: r.candidate.code,
      result: 'applied',
      reason: null,
      blocked_by: null,
      detail: null,
    });
  }

  /* line allocations + tax on the discounted price, line by line */
  let discountTotal = new Decimal(0);
  let taxTotal = new Decimal(0);
  const allocations: LineAllocation[] = cart.lines.map((line) => {
    const grossLine = units
      .filter((u) => u.line_key === line.key)
      .reduce((acc, u) => acc.plus(u.price), new Decimal(0));
    const discount = unitTotals.get(line.key) ?? new Decimal(0);
    const net = grossLine.minus(discount);
    const tax = line.tax_rate
      ? roundMoney(net.times(line.tax_rate), scale)
      : new Decimal(0);

    discountTotal = discountTotal.plus(discount);
    taxTotal = taxTotal.plus(tax);

    return {
      line_key: line.key,
      line_no: line.line_no,
      gross: money4(grossLine),
      discount: money4(discount),
      net: money4(net),
      tax: money4(tax),
      by_promotion: [
        ...(lineByPromo.get(line.key) ?? new Map<string, Decimal>()).entries(),
      ].map(([promotionId, amount]) => ({
        promotion_id: promotionId,
        amount: money4(amount),
      })),
    };
  });

  const feeDiscount = results.reduce(
    (acc, r) => acc.plus(r.outcome.delivery_discount),
    new Decimal(0),
  );
  const totalBeforeTax = gross
    .minus(discountTotal)
    .plus(run.fee)
    .minus(feeDiscount);

  let vip: VipDecision | null = null;

  if (ctx.vip) {
    const rejection = trace.find(
      (t) =>
        t.promotion_id === `vip:${ctx.vip?.tier_id}` && t.result === 'rejected',
    );

    vipSuppressedReason = rejection ? rejection.reason : null;
    vip = {
      tier_id: ctx.vip.tier_id,
      applies: vipApplied !== null,
      suppress: vipApplied === null && vipCandidate !== null,
      discount_amount: vipApplied
        ? money4(itemsTotal(vipApplied.outcome))
        : money4(new Decimal(0)),
      reason: vipSuppressedReason,
    };
  }

  return {
    applied,
    vip,
    totals: {
      subtotal_before_discount: money4(gross),
      total_promo_discount: money4(discountTotal),
      delivery_fee_gross: money4(run.fee),
      delivery_fee_discount: money4(feeDiscount),
      total_before_tax: money4(totalBeforeTax),
      total_tax: money4(taxTotal),
      grand_total: money4(totalBeforeTax.plus(taxTotal)),
      capped_amount: money4(totalCapped),
    },
    line_allocations: allocations,
    suggested_lines: suggested,
    hints,
    points,
    decision_trace: trace,
    margin_breaches: marginBreaches,
    stacking_strategy: strategy,
  };
}
