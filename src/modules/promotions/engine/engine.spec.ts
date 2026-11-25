import Decimal from 'decimal.js';

import { validateConditionTree } from './conditions';
import { evaluateCart } from './engine';
import type {
  BenefitDef,
  EngineCart,
  EngineContext,
  PromoDef,
} from './engine.types';
import { allocate } from './money';

const BRANCH = '11111111-1111-4111-8111-111111111111';
const PIZZA = 'pizza';
const DRINK = 'drink';

function benefit(
  partial: Partial<BenefitDef> & Pick<BenefitDef, 'benefit_type'>,
): BenefitDef {
  return {
    scope: 'order',
    value_numeric: '0',
    max_discount_amount: null,
    max_applications_per_order: 1,
    target_items: null,
    params: null,
    ...partial,
  };
}

function promo(id: string, partial: Partial<PromoDef>): PromoDef {
  return {
    id,
    code: id.toUpperCase(),
    version_no: 1,
    name_ar: id,
    name_en: id,
    promo_type: 'percentage_discount',
    status: 'active',
    priority: 100,
    exclusivity: 'stackable',
    stacking_group_code: null,
    apply_on: 'order',
    stack_basis: 'post_discount',
    valid_from: null,
    valid_to: null,
    created_at: '2026-01-01T00:00:00Z',
    requires_coupon: false,
    params: {},
    rules: [],
    tiers: [],
    slots: [],
    all_channels: true,
    channels: [],
    all_branches: true,
    branch_ids: [],
    excluded_branch_ids: [],
    windows: [],
    excluded_dates: [],
    customer_scopes: [],
    limits: [],
    conflicts: [],
    ...partial,
  };
}

function rule(benefits: BenefitDef[]): PromoDef['rules'] {
  return [
    { id: 'r1', rule_priority: 1, label: null, conditions: null, benefits },
  ];
}

function ctx(partial: Partial<EngineContext> = {}): EngineContext {
  return {
    branch_id: BRANCH,
    branch_timezone: 'Asia/Amman',
    business_date: null,
    channel: 'dine_in',
    order_type: 'dine_in',
    now: new Date('2026-08-06T12:05:00Z'),
    customer: null,
    coupon_matches: [],
    payment_method: null,
    catalog: {},
    counters: {},
    vip: null,
    manual_discount_total: '0',
    margin_policies: [],
    item_costs: {},
    margin_override_approved: false,
    settings: {
      stacking_mode: 'priority',
      vip_precedence: 'canon',
      best_combo_cap: 200,
      max_total_discount_percent: null,
      max_total_discount_amount: null,
      currency_scale: 3,
    },
    ignore_schedule: false,
    ignore_usage: false,
    ...partial,
  };
}

function cart(
  lines: { item: string; qty: number; price: string }[],
  fee = '0',
): EngineCart {
  return {
    delivery_fee: fee,
    lines: lines.map((l, i) => ({
      key: `L${i + 1}`,
      line_no: i + 1,
      item_id: l.item,
      name: l.item,
      category_ids: [],
      quantity: String(l.qty),
      unit_price: l.price,
      tax_rate: '0.1600',
    })),
  };
}

describe('allocate (largest remainder)', () => {
  it('parts add up to the total exactly', () => {
    const parts = allocate(
      new Decimal('1.000'),
      [new Decimal(1), new Decimal(1), new Decimal(1)],
      3,
    );
    const sum = parts.reduce((a, b) => a.plus(b), new Decimal(0));

    expect(sum.toFixed(3)).toBe('1.000');
  });
});

describe('percentage and amount', () => {
  it('10% off the cart, tax on the discounted price', () => {
    const result = evaluateCart(
      [
        promo('p10', {
          rules: rule([
            benefit({
              benefit_type: 'percentage_discount',
              value_numeric: '10',
            }),
          ]),
        }),
      ],
      cart([
        { item: PIZZA, qty: 2, price: '6.5000' },
        { item: DRINK, qty: 1, price: '1.8000' },
      ]),
      ctx(),
    );

    expect(result.totals.total_promo_discount).toBe('1.4800');
    expect(result.totals.subtotal_before_discount).toBe('14.8000');
    const sum = result.line_allocations.reduce(
      (a, l) => a.plus(l.discount),
      new Decimal(0),
    );

    expect(sum.toFixed(4)).toBe(result.totals.total_promo_discount);
  });

  it('a fixed amount never takes the cart below zero', () => {
    const result = evaluateCart(
      [
        promo('a5', {
          rules: rule([
            benefit({
              benefit_type: 'fixed_amount_discount',
              value_numeric: '5',
            }),
          ]),
        }),
      ],
      cart([{ item: DRINK, qty: 1, price: '3.0000' }]),
      ctx(),
    );

    expect(result.totals.total_promo_discount).toBe('3.0000');
  });
});

describe('second item and bogo', () => {
  it('second item at half price takes the cheaper of each pair', () => {
    const result = evaluateCart(
      [
        promo('half', {
          promo_type: 'second_item_discount',
          rules: rule([
            benefit({
              benefit_type: 'second_item_discount',
              value_numeric: '50',
              max_applications_per_order: 5,
              params: {
                group_size: 2,
                discounted_qty_per_group: 1,
                policy: 'cheapest_matched',
              },
            }),
          ]),
        }),
      ],
      cart([
        { item: PIZZA, qty: 3, price: '6.5000' },
        { item: DRINK, qty: 1, price: '4.0000' },
      ]),
      ctx(),
    );

    /* sorted 6.5,6.5,6.5,4 -> pairs (6.5,6.5) and (6.5,4): halves 3.25 + 2.00 */
    expect(result.totals.total_promo_discount).toBe('5.2500');
  });

  it('buy 1 get 1 free, one repeat by default', () => {
    const result = evaluateCart(
      [
        promo('bogo', {
          promo_type: 'bogo',
          rules: rule([
            benefit({
              benefit_type: 'bogo',
              params: { buy_qty: 1, get_qty: 1 },
            }),
          ]),
        }),
      ],
      cart([{ item: PIZZA, qty: 3, price: '6.0000' }]),
      ctx(),
    );

    expect(result.totals.total_promo_discount).toBe('6.0000');
    expect(result.applied[0].lines[0].is_free_item).toBe(true);
  });
});

describe('stacking', () => {
  const p1 = promo('a', {
    priority: 10,
    exclusivity: 'exclusive_global',
    rules: rule([
      benefit({ benefit_type: 'percentage_discount', value_numeric: '10' }),
    ]),
  });
  const p2 = promo('b', {
    priority: 20,
    exclusivity: 'stackable',
    rules: rule([
      benefit({ benefit_type: 'percentage_discount', value_numeric: '20' }),
    ]),
  });

  it('exclusive_global applies alone', () => {
    const result = evaluateCart(
      [p1, p2],
      cart([{ item: PIZZA, qty: 1, price: '10.0000' }]),
      ctx(),
    );

    expect(result.applied).toHaveLength(1);
    expect(result.applied[0].promotion_id).toBe('a');
    expect(
      result.decision_trace.some(
        (t) => t.reason === 'BLOCKED_BY_EXCLUSIVE' && t.blocked_by === 'a',
      ),
    ).toBe(true);
  });

  it('two stackable promotions combine, the second on what is left', () => {
    const s1 = promo('s1', {
      priority: 10,
      rules: rule([
        benefit({ benefit_type: 'percentage_discount', value_numeric: '10' }),
      ]),
    });
    const s2 = promo('s2', {
      priority: 20,
      rules: rule([
        benefit({ benefit_type: 'percentage_discount', value_numeric: '20' }),
      ]),
    });
    const result = evaluateCart(
      [s1, s2],
      cart([{ item: PIZZA, qty: 1, price: '10.0000' }]),
      ctx(),
    );

    expect(result.totals.total_promo_discount).toBe('2.8000');
  });

  it('best for customer picks the larger combination', () => {
    const c = ctx();

    c.settings.stacking_mode = 'best_for_customer';

    const big = promo('big', {
      priority: 5,
      exclusivity: 'exclusive_global',
      rules: rule([
        benefit({ benefit_type: 'percentage_discount', value_numeric: '5' }),
      ]),
    });
    const s1 = promo('s1', {
      priority: 10,
      rules: rule([
        benefit({ benefit_type: 'percentage_discount', value_numeric: '10' }),
      ]),
    });
    const s2 = promo('s2', {
      priority: 20,
      rules: rule([
        benefit({ benefit_type: 'percentage_discount', value_numeric: '20' }),
      ]),
    });
    const result = evaluateCart(
      [big, s1, s2],
      cart([{ item: PIZZA, qty: 1, price: '10.0000' }]),
      c,
    );

    expect(result.applied.map((a) => a.promotion_id).sort()).toEqual([
      's1',
      's2',
    ]);
    expect(result.stacking_strategy).toBe('best_for_customer');
  });

  it('same priority and group: the larger discount wins', () => {
    const g1 = promo('g1', {
      priority: 10,
      exclusivity: 'exclusive_in_group',
      stacking_group_code: 'G',
      rules: rule([
        benefit({ benefit_type: 'percentage_discount', value_numeric: '10' }),
      ]),
    });
    const g2 = promo('g2', {
      priority: 10,
      exclusivity: 'exclusive_in_group',
      stacking_group_code: 'G',
      rules: rule([
        benefit({ benefit_type: 'percentage_discount', value_numeric: '15' }),
      ]),
    });
    const result = evaluateCart(
      [g1, g2],
      cart([{ item: PIZZA, qty: 1, price: '10.0000' }]),
      ctx(),
    );

    expect(result.applied[0].promotion_id).toBe('g2');
  });
});

describe('VIP precedence (CANON 9.9)', () => {
  const vip = {
    tier_id: 'tier-gold',
    tier_code: 'GOLD',
    discount_type: 'percentage' as const,
    discount_value: '10',
    max_discount_amount: null,
    stackable: false,
  };
  const general = promo('gen', {
    exclusivity: 'exclusive_in_group',
    rules: rule([
      benefit({ benefit_type: 'percentage_discount', value_numeric: '20' }),
    ]),
  });

  it('the VIP discount beats a general promotion that is not stackable', () => {
    const result = evaluateCart(
      [general],
      cart([{ item: PIZZA, qty: 1, price: '10.0000' }]),
      ctx({ vip }),
    );

    expect(result.applied).toHaveLength(1);
    expect(result.applied[0].source).toBe('vip_auto');
    expect(result.vip?.applies).toBe(true);
    expect(
      result.decision_trace.some((t) => t.reason === 'BLOCKED_BY_VIP'),
    ).toBe(true);
  });

  it('a stackable promotion combines with VIP', () => {
    const stackable = promo('stk', {
      exclusivity: 'stackable',
      rules: rule([
        benefit({ benefit_type: 'percentage_discount', value_numeric: '20' }),
      ]),
    });
    const result = evaluateCart(
      [stackable],
      cart([{ item: PIZZA, qty: 1, price: '10.0000' }]),
      ctx({ vip }),
    );

    expect(result.applied).toHaveLength(2);
    expect(result.totals.total_promo_discount).toBe('2.8000');
  });

  it('promotion_first mode: VIP steps aside', () => {
    const c = ctx({ vip });

    c.settings.vip_precedence = 'promotion_first';

    const result = evaluateCart(
      [general],
      cart([{ item: PIZZA, qty: 1, price: '10.0000' }]),
      c,
    );

    expect(result.applied[0].source).toBe('promotion');
    expect(result.vip?.suppress).toBe(true);
  });
});

describe('time and scope', () => {
  const happy = promo('hh', {
    windows: [{ day_of_week: 4, start: '15:00', end: '17:00' }],
    rules: rule([
      benefit({ benefit_type: 'percentage_discount', value_numeric: '10' }),
    ]),
  });

  it('reads the window in the branch time zone (Thursday 15:05 Amman)', () => {
    const inside = evaluateCart(
      [happy],
      cart([{ item: PIZZA, qty: 1, price: '10.0000' }]),
      ctx(),
    );
    const outside = evaluateCart(
      [happy],
      cart([{ item: PIZZA, qty: 1, price: '10.0000' }]),
      ctx({ now: new Date('2026-08-06T14:05:00Z') }),
    );

    expect(inside.applied).toHaveLength(1);
    expect(outside.applied).toHaveLength(0);
    expect(outside.decision_trace[0].reason).toBe('TIME_WINDOW_NOT_MATCHED');
  });

  it('a promotion with no branch scope does not run', () => {
    const none = promo('none', {
      all_branches: false,
      branch_ids: [],
      rules: rule([
        benefit({ benefit_type: 'percentage_discount', value_numeric: '10' }),
      ]),
    });
    const result = evaluateCart(
      [none],
      cart([{ item: PIZZA, qty: 1, price: '10.0000' }]),
      ctx(),
    );

    expect(result.applied).toHaveLength(0);
  });
});

describe('combo, tiers, delivery, cap', () => {
  it('a combo is priced as a whole and the parts add up', () => {
    const combo = promo('combo', {
      promo_type: 'combo',
      params: { bundle_price: '9.0000' },
      slots: [
        {
          slot_no: 1,
          name_ar: 'main',
          name_en: null,
          required_qty: 1,
          is_mandatory: true,
          items: [{ item_id: PIZZA, upcharge: '0' }],
        },
        {
          slot_no: 2,
          name_ar: 'drink',
          name_en: null,
          required_qty: 1,
          is_mandatory: true,
          items: [{ item_id: DRINK, upcharge: '0' }],
        },
      ],
    });
    const result = evaluateCart(
      [combo],
      cart([
        { item: PIZZA, qty: 1, price: '8.0000' },
        { item: DRINK, qty: 1, price: '2.5000' },
      ]),
      ctx(),
    );

    expect(result.totals.total_promo_discount).toBe('1.5000');
    expect(result.applied[0].lines).toHaveLength(2);
  });

  it('the highest reached tier only, with a hint for the next', () => {
    const tiered = promo('tier', {
      promo_type: 'tiered_discount',
      tiers: [
        {
          tier_no: 1,
          min_amount: '10.0000',
          benefit_type: 'percentage_discount',
          value_numeric: '5',
          basis: 'subtotal',
        },
        {
          tier_no: 2,
          min_amount: '20.0000',
          benefit_type: 'percentage_discount',
          value_numeric: '10',
          basis: 'subtotal',
        },
        {
          tier_no: 3,
          min_amount: '30.0000',
          benefit_type: 'percentage_discount',
          value_numeric: '15',
          basis: 'subtotal',
        },
      ],
    });
    const result = evaluateCart(
      [tiered],
      cart([{ item: PIZZA, qty: 3, price: '7.0000' }]),
      ctx(),
    );

    expect(result.applied[0].applied_tier_no).toBe(2);
    expect(result.totals.total_promo_discount).toBe('2.1000');
    expect(result.hints[0].type).toBe('next_tier');
  });

  it('free delivery is a separate discount on the fee', () => {
    const free = promo('fd', {
      promo_type: 'free_delivery',
      rules: rule([benefit({ benefit_type: 'free_delivery' })]),
    });
    const result = evaluateCart(
      [free],
      cart([{ item: PIZZA, qty: 1, price: '10.0000' }], '2.0000'),
      ctx(),
    );

    expect(result.totals.delivery_fee_discount).toBe('2.0000');
    expect(result.totals.total_promo_discount).toBe('0.0000');
  });

  it('the total cap trims the last promotion and records the cut', () => {
    const c = ctx();

    c.settings.max_total_discount_percent = '30';

    const s1 = promo('s1', {
      priority: 10,
      rules: rule([
        benefit({ benefit_type: 'percentage_discount', value_numeric: '25' }),
      ]),
    });
    const s2 = promo('s2', {
      priority: 20,
      rules: rule([
        benefit({ benefit_type: 'percentage_discount', value_numeric: '20' }),
      ]),
    });
    const result = evaluateCart(
      [s1, s2],
      cart([{ item: PIZZA, qty: 1, price: '10.0000' }]),
      c,
    );

    expect(result.totals.total_promo_discount).toBe('3.0000');
    expect(result.totals.capped_amount).toBe('1.0000');
  });

  it('manual discount counts against the cap', () => {
    const c = ctx({ manual_discount_total: '2.0000' });

    c.settings.max_total_discount_percent = '30';

    const s1 = promo('s1', {
      rules: rule([
        benefit({ benefit_type: 'percentage_discount', value_numeric: '25' }),
      ]),
    });
    const result = evaluateCart(
      [s1],
      cart([{ item: PIZZA, qty: 1, price: '10.0000' }]),
      c,
    );

    expect(result.totals.total_promo_discount).toBe('1.0000');
  });

  it('a usage limit that is reached stops the promotion', () => {
    const limited = promo('lim', {
      limits: [{ limit_type: 'max_total_redemptions', limit_value: '5' }],
      rules: rule([
        benefit({ benefit_type: 'percentage_discount', value_numeric: '10' }),
      ]),
    });
    const result = evaluateCart(
      [limited],
      cart([{ item: PIZZA, qty: 1, price: '10.0000' }]),
      ctx({
        counters: { lim: { total: { used_count: 5, used_amount: '0' } } },
      }),
    );

    expect(result.applied).toHaveLength(0);
    expect(result.decision_trace[0].reason).toBe('USAGE_LIMIT_REACHED');
  });

  it('the same input always gives the same output', () => {
    const list = [
      promo('s1', {
        priority: 10,
        rules: rule([
          benefit({ benefit_type: 'percentage_discount', value_numeric: '10' }),
        ]),
      }),
      promo('s2', {
        priority: 10,
        rules: rule([
          benefit({ benefit_type: 'percentage_discount', value_numeric: '10' }),
        ]),
      }),
    ];
    const a = evaluateCart(
      list,
      cart([{ item: PIZZA, qty: 2, price: '3.3330' }]),
      ctx(),
    );
    const b = evaluateCart(
      [...list].reverse(),
      cart([{ item: PIZZA, qty: 2, price: '3.3330' }]),
      ctx(),
    );

    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });
});

describe('condition validation', () => {
  it('rejects a contradiction', () => {
    const issues = validateConditionTree({
      op: 'and',
      children: [
        { type: 'cart_subtotal', operator: 'gt', value: '100' },
        { type: 'cart_subtotal', operator: 'lt', value: '50' },
      ],
    });

    expect(issues[0].code).toBe('PRM_CONTRADICTORY_CONDITION');
  });

  it('rejects a tree that is too deep', () => {
    const issues = validateConditionTree({
      op: 'and',
      children: [
        {
          op: 'or',
          children: [
            {
              op: 'not',
              children: [
                {
                  op: 'and',
                  children: [
                    { type: 'channel', operator: 'in', value: ['dine_in'] },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });

    expect(issues[0].code).toBe('PRM_CONDITION_LIMIT');
  });
});
