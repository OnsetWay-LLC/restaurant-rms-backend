import { checkMealLine, priceMealLine } from './menu-combo-meals';
import type { MealChoiceView, MealSlotView } from './menu-combo-meals';

/* "وجبة العيلة" 10.000 - the examples of the contract (meals-v2 section 6) */
const choice = (
  id: string,
  delta: string,
  extra: string | null = null,
  options: { id: string; price_delta: string }[] = [],
): MealChoiceView => ({
  choice_id: id,
  item_id: `item-${id}`,
  price_delta: delta,
  extra_price: extra,
  preset_modifiers: [],
  available: true,
  modifier_groups: options.length ? [{ id: 'sauce', options }] : [],
});

const slots: MealSlotView[] = [
  {
    id: 'burgers',
    mode: 'fixed',
    included: [{ choice_id: 'burger', quantity: 2 }],
    max_extra: 0,
    min_select: 2,
    max_select: 2,
    items: [choice('burger', '0')],
  },
  {
    id: 'drinks',
    mode: 'swap',
    included: [{ choice_id: 'pepsi', quantity: 5 }],
    max_extra: 0,
    min_select: 5,
    max_select: 5,
    items: [
      choice('pepsi', '0'),
      choice('orange', '0.25'),
      choice('pepsi-large', '0.5'),
    ],
  },
  {
    id: 'fries',
    mode: 'extra',
    included: [{ choice_id: 'fries', quantity: 1 }],
    max_extra: 2,
    min_select: 1,
    max_select: 3,
    items: [
      choice('fries', '0', '1.5', [{ id: 'cheese', price_delta: '0.4' }]),
      choice('wedges', '0.3'),
    ],
  },
];

const line = (
  drinks: [string, number][],
  fries: {
    choice_id: string;
    quantity: number;
    modifiers?: { group_id: string; option_id: string }[];
  }[],
  burgers = 2,
) => ({
  quantity: 1,
  slots: [
    { slot_id: 'burgers', units: [{ choice_id: 'burger', quantity: burgers }] },
    {
      slot_id: 'drinks',
      units: drinks.map(([choice_id, quantity]) => ({ choice_id, quantity })),
    },
    { slot_id: 'fries', units: fries },
  ],
});

const price = (l: ReturnType<typeof line>) =>
  priceMealLine('10.0000', slots, l).unit_price;

describe('meals v2 rules', () => {
  const base: [string, number][] = [['pepsi', 5]];

  it('default = 10.0000', () => {
    const l = line(base, [{ choice_id: 'fries', quantity: 1 }]);

    expect(checkMealLine(slots, l)).toEqual([]);
    expect(price(l)).toBe('10.0000');
  });

  it('swap two drinks = 10.5000', () => {
    const l = line(
      [
        ['pepsi', 3],
        ['orange', 2],
      ],
      [{ choice_id: 'fries', quantity: 1 }],
    );

    expect(price(l)).toBe('10.5000');
  });

  it('pepsi 2 + orange 2 + large 1 = 11.0000', () => {
    const l = line(
      [
        ['pepsi', 2],
        ['orange', 2],
        ['pepsi-large', 1],
      ],
      [{ choice_id: 'fries', quantity: 1 }],
    );

    expect(price(l)).toBe('11.0000');
  });

  it('fries 3 = 13.0000, with cheese on the 3 = 14.2000', () => {
    expect(price(line(base, [{ choice_id: 'fries', quantity: 3 }]))).toBe(
      '13.0000',
    );
    expect(
      price(
        line(base, [
          {
            choice_id: 'fries',
            quantity: 3,
            modifiers: [{ group_id: 'sauce', option_id: 'cheese' }],
          },
        ]),
      ),
    ).toBe('14.2000');
  });

  it('fries 4 = too_many (max 3)', () => {
    expect(
      checkMealLine(slots, line(base, [{ choice_id: 'fries', quantity: 4 }])),
    ).toEqual([{ code: 'too_many', slot_id: 'fries', max: 3 }]);
  });

  it('wedges 1 = 10.3000', () => {
    expect(price(line(base, [{ choice_id: 'wedges', quantity: 1 }]))).toBe(
      '10.3000',
    );
  });

  it('fries 1 + wedges 1 = 11.8000 (wedges inside as a swap, fries extra)', () => {
    const l = line(base, [
      { choice_id: 'fries', quantity: 1 },
      { choice_id: 'wedges', quantity: 1 },
    ]);

    expect(checkMealLine(slots, l)).toEqual([]);
    expect(price(l)).toBe('11.8000');
  });

  it('wedges 2 = not_extra', () => {
    expect(
      checkMealLine(slots, line(base, [{ choice_id: 'wedges', quantity: 2 }])),
    ).toEqual([{ code: 'not_extra', slot_id: 'fries', choice_id: 'wedges' }]);
  });

  it('burger 1 = fixed_changed; pepsi 4 = too_few (min 5)', () => {
    expect(
      checkMealLine(
        slots,
        line(base, [{ choice_id: 'fries', quantity: 1 }], 1),
      ),
    ).toEqual([{ code: 'fixed_changed', slot_id: 'burgers' }]);
    expect(
      checkMealLine(
        slots,
        line([['pepsi', 4]], [{ choice_id: 'fries', quantity: 1 }]),
      ),
    ).toEqual([{ code: 'too_few', slot_id: 'drinks', min: 5 }]);
  });

  it('old meal (5.000, wedges 0.50) with wedges 1 = 5.5000', () => {
    const old: MealSlotView[] = [
      {
        id: 's',
        mode: null,
        included: [],
        max_extra: 0,
        min_select: 1,
        max_select: 1,
        items: [choice('wedges', '0.5')],
      },
    ];
    const l = {
      quantity: 1,
      slots: [{ slot_id: 's', units: [{ choice_id: 'wedges', quantity: 1 }] }],
    };

    expect(checkMealLine(old, l)).toEqual([]);
    expect(priceMealLine('5.0000', old, l).unit_price).toBe('5.5000');
  });
});
