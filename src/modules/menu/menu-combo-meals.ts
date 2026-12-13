import Decimal from 'decimal.js';

/*
 * E6/E9: the rules of a v2 meal slot. Pure functions (no database), shared by the
 * admin validation, the branch menu and the order line check.
 */
export const SLOT_MODES = ['fixed', 'swap', 'extra'] as const;
export type SlotMode = (typeof SLOT_MODES)[number];

export interface IncludedEntry {
  choice_id: string;
  quantity: number;
}

export interface PresetModifier {
  group_id: string;
  option_id: string;
}

export interface SlotRuleInput {
  mode: SlotMode | null;
  included: IncludedEntry[];
  max_extra: number;
  min_select: number;
  max_select: number;
}

export interface SlotRule {
  min: number;
  max: number;
  /* included units by choice (merged, quantity > 0) */
  included: Map<string, number>;
  included_count: number;
}

/* `included` merged by choice_id; entries with quantity <= 0 are dropped */
export function mergeIncluded(included: IncludedEntry[]): Map<string, number> {
  const merged = new Map<string, number>();

  for (const entry of included) {
    if (!(entry.quantity > 0)) continue;

    merged.set(
      entry.choice_id,
      (merged.get(entry.choice_id) ?? 0) + entry.quantity,
    );
  }

  return merged;
}

/* slotRule of the contract (meals-v2 section 6) */
export function slotRule(slot: SlotRuleInput): SlotRule {
  const included = mergeIncluded(slot.included);
  const includedCount = [...included.values()].reduce((a, b) => a + b, 0);

  if (slot.mode === null || (slot.mode !== 'fixed' && includedCount === 0)) {
    return {
      min: slot.min_select,
      max: Math.max(slot.max_select, slot.min_select),
      included: new Map(),
      included_count: 0,
    };
  }

  if (slot.mode === 'fixed' || slot.mode === 'swap') {
    return {
      min: includedCount,
      max: includedCount,
      included,
      included_count: includedCount,
    };
  }

  return {
    min: includedCount,
    max: includedCount + slot.max_extra,
    included,
    included_count: includedCount,
  };
}

/* what is stored in min_select / max_select of a v2 slot (for display and the old checks) */
export function storedBounds(
  mode: SlotMode,
  included: IncludedEntry[],
  maxExtra: number,
): { min: number; max: number } {
  const count = [...mergeIncluded(included).values()].reduce(
    (a, b) => a + b,
    0,
  );

  return mode === 'extra'
    ? { min: count, max: count + maxExtra }
    : { min: count, max: count };
}

export interface ChoiceLite {
  choice_id: string;
  item_id: string;
  price_delta: string;
  extra_price: string | null;
  preset_modifiers: PresetModifier[];
}

export interface SlotIssue {
  code: string;
  [key: string]: unknown;
}

/* everything wrong with ONE v2 slot (admin side); [] = valid */
export function checkV2Slot(
  slot: {
    mode: SlotMode | null;
    included: IncludedEntry[];
    max_extra: number;
  },
  choices: ChoiceLite[],
  presetCheck: (choice: ChoiceLite) => SlotIssue[],
): SlotIssue[] {
  const issues: SlotIssue[] = [];

  if (slot.mode === null) {
    if (slot.included.length > 0 || slot.max_extra > 0) {
      issues.push({ code: 'mode_required' });
    }

    return issues;
  }

  const ids = new Set(choices.map((c) => c.choice_id));
  const seen = new Set<string>();

  for (const entry of slot.included) {
    if (!ids.has(entry.choice_id)) {
      issues.push({ code: 'unknown_choice', choice_id: entry.choice_id });
    }

    if (!Number.isInteger(entry.quantity) || entry.quantity < 1) {
      issues.push({ code: 'invalid_quantity', choice_id: entry.choice_id });
    }

    if (seen.has(entry.choice_id)) {
      issues.push({ code: 'duplicate_included', choice_id: entry.choice_id });
    }

    seen.add(entry.choice_id);
  }

  if (slot.included.length === 0) issues.push({ code: 'included_required' });

  if (slot.mode !== 'extra' && slot.max_extra > 0) {
    issues.push({ code: 'max_extra_not_allowed' });
  }

  if (
    slot.mode === 'extra' &&
    slot.max_extra > 0 &&
    !choices.some((c) => c.extra_price !== null)
  ) {
    issues.push({ code: 'extra_price_required' });
  }

  for (const choice of choices) {
    if (choice.extra_price !== null && new Decimal(choice.extra_price).lt(0)) {
      issues.push({ code: 'invalid_extra_price', choice_id: choice.choice_id });
    }

    issues.push(...presetCheck(choice));
  }

  return issues;
}

/* ------------------------------------------------------------------ */
/* E9: checking and pricing ONE meal line (meals-v2 section 6)         */
/* ------------------------------------------------------------------ */

export interface MealModifierPick {
  group_id: string;
  option_id: string;
}

export interface MealUnitInput {
  choice_id: string;
  quantity: number;
  modifiers?: MealModifierPick[];
}

export interface MealLineInput {
  quantity: number;
  slots: { slot_id: string; units: MealUnitInput[] }[];
}

export interface MealChoiceView {
  choice_id: string;
  item_id: string;
  name?: string;
  price_delta: string;
  extra_price: string | null;
  preset_modifiers: PresetModifier[];
  available: boolean;
  /* the customer's own add-ons of the item: option prices */
  modifier_groups: {
    id: string;
    options: { id: string; price_delta: string }[];
  }[];
}

export interface MealSlotView {
  id: string;
  mode: SlotMode | null;
  included: IncludedEntry[];
  max_extra: number;
  min_select: number;
  max_select: number;
  items: MealChoiceView[];
}

export type UnitKind = 'included' | 'swap' | 'extra';

export interface MealUnitPart {
  choice_id: string;
  item_id: string;
  name: string | null;
  quantity: number;
  kind: UnitKind;
  /* what this part adds to the price of ONE meal (4 decimals) */
  price: string;
  modifiers: MealModifierPick[];
}

export interface MealPrice {
  /* ONE meal */
  unit_price: string;
  /* x line quantity */
  line_price: string;
  slots: { slot_id: string; units: MealUnitPart[] }[];
}

interface UnitMods {
  quantity: number;
  picks: MealModifierPick[];
}

function unitsOf(
  line: MealLineInput,
  slotId: string,
): Map<string, { quantity: number; modifiers: UnitMods[] }> {
  const map = new Map<string, { quantity: number; modifiers: UnitMods[] }>();
  const slot = line.slots.find((s) => s.slot_id === slotId);

  for (const unit of slot?.units ?? []) {
    const entry = map.get(unit.choice_id) ?? { quantity: 0, modifiers: [] };

    entry.quantity += unit.quantity;
    entry.modifiers.push({
      quantity: unit.quantity,
      picks: unit.modifiers ?? [],
    });
    map.set(unit.choice_id, entry);
  }

  return map;
}

/*
 * Who is inside the included places and who is an extra (swap-first):
 * 1) choices WITHOUT extra_price (cheapest price_delta first) - they cannot be
 *    extras, so they must sit inside as swaps;
 * 2) then the included choices up to their quantity;
 * 3) then the rest, cheapest price_delta first.
 * Whatever is left is an extra (extra mode only).
 */
export function extrasOf(
  slot: MealSlotView,
  counts: Map<string, number>,
): { placed: Map<string, number>; extra: Map<string, number> } {
  const rule = slotRule(slot);
  const extra = new Map(counts);
  const placed = new Map<string, number>();
  let room = rule.included_count;
  const entry = (id: string): MealChoiceView | undefined =>
    slot.items.find((c) => c.choice_id === id);
  const delta = (id: string): Decimal =>
    new Decimal(entry(id)?.price_delta ?? 0);
  const fill = (choiceId: string, most: number): void => {
    const take = Math.min(most, extra.get(choiceId) ?? 0, room);

    extra.set(choiceId, (extra.get(choiceId) ?? 0) - take);
    placed.set(choiceId, (placed.get(choiceId) ?? 0) + take);
    room -= take;
  };

  /* same order as the frontend rules: ties keep the order of the units sent */
  [...counts.keys()]
    .filter((id) => (entry(id)?.extra_price ?? null) === null)
    .sort((a, b) => delta(a).comparedTo(delta(b)))
    .forEach((id) => fill(id, Infinity));

  for (const [choiceId, qty] of rule.included) fill(choiceId, qty);

  [...extra.entries()]
    .filter(([, n]) => n > 0)
    .sort((a, b) => delta(a[0]).comparedTo(delta(b[0])))
    .forEach(([id]) => fill(id, Infinity));

  for (const [id, n] of [...extra]) if (n <= 0) extra.delete(id);

  return { placed, extra };
}

/* every problem of the line at once; [] = valid (checkComboLine of the contract) */
export function checkMealLine(
  slots: MealSlotView[],
  line: MealLineInput,
): SlotIssue[] {
  const issues: SlotIssue[] = [];

  for (const given of line.slots) {
    if (!slots.some((s) => s.id === given.slot_id)) {
      issues.push({ code: 'unknown_slot', slot_id: given.slot_id });
    }
  }

  for (const slot of slots) {
    const counts = new Map<string, number>();
    const given = unitsOf(line, slot.id);

    for (const [choiceId, entry] of given) counts.set(choiceId, entry.quantity);

    for (const [choiceId, entry] of given) {
      const choice = slot.items.find((c) => c.choice_id === choiceId);

      if (!choice) {
        issues.push({
          code: 'unknown_choice',
          slot_id: slot.id,
          choice_id: choiceId,
        });
        continue;
      }

      if (!choice.available) {
        issues.push({
          code: 'unavailable',
          slot_id: slot.id,
          choice_id: choiceId,
        });
      }

      for (const mods of entry.modifiers) {
        for (const pick of mods.picks) {
          const group = choice.modifier_groups.find(
            (g) => g.id === pick.group_id,
          );

          if (!group?.options.some((o) => o.id === pick.option_id)) {
            issues.push({
              code: 'invalid_modifier',
              slot_id: slot.id,
              choice_id: choiceId,
              group_id: pick.group_id,
              option_id: pick.option_id,
            });
          }
        }
      }
    }

    const rule = slotRule(slot);
    const total = [...counts.values()].reduce((a, b) => a + b, 0);

    if (slot.mode === 'fixed') {
      const same =
        [...counts.keys()].every((id) => rule.included.has(id)) &&
        [...rule.included].every(([id, q]) => (counts.get(id) ?? 0) === q);

      if (!same) issues.push({ code: 'fixed_changed', slot_id: slot.id });
      continue;
    }

    if (total < rule.min) {
      issues.push({ code: 'too_few', slot_id: slot.id, min: rule.min });
    }

    if (total > rule.max) {
      issues.push({ code: 'too_many', slot_id: slot.id, max: rule.max });
    }

    if (slot.mode === 'extra' && rule.included_count > 0) {
      const { extra } = extrasOf(slot, counts);

      for (const [choiceId, n] of extra) {
        const choice = slot.items.find((c) => c.choice_id === choiceId);

        if (n > 0 && choice?.extra_price === null) {
          issues.push({
            code: 'not_extra',
            slot_id: slot.id,
            choice_id: choiceId,
          });
        }
      }
    }
  }

  return issues;
}

/* the price of a VALID line (comboLinePrice of the contract); 4 decimals */
export function priceMealLine(
  basePrice: string,
  slots: MealSlotView[],
  line: MealLineInput,
  names: Map<string, string> = new Map(),
): MealPrice {
  let unit = new Decimal(basePrice);
  const out: MealPrice['slots'] = [];

  for (const slot of slots) {
    const given = unitsOf(line, slot.id);
    const counts = new Map<string, number>();

    for (const [id, entry] of given) counts.set(id, entry.quantity);

    const rule = slotRule(slot);
    const v2 =
      slot.mode !== null && (slot.mode === 'fixed' || rule.included_count > 0);
    const parts: MealUnitPart[] = [];
    const extra =
      v2 && slot.mode !== 'fixed'
        ? extrasOf(slot, counts).extra
        : new Map<string, number>();

    for (const [choiceId, entry] of given) {
      const choice = slot.items.find((c) => c.choice_id === choiceId);

      if (!choice) continue;

      const mods = entry.modifiers.flatMap((m) => m.picks);
      const modsPrice = entry.modifiers.reduce(
        (sum, m) =>
          m.picks.reduce((s, pick) => {
            const option = choice.modifier_groups
              .find((g) => g.id === pick.group_id)
              ?.options.find((o) => o.id === pick.option_id);

            return s.plus(
              new Decimal(option?.price_delta ?? 0).times(m.quantity),
            );
          }, sum),
        new Decimal(0),
      );
      const name = names.get(choiceId) ?? choice.name ?? null;
      const push = (kind: UnitKind, quantity: number, price: Decimal): void => {
        if (quantity > 0) {
          parts.push({
            choice_id: choiceId,
            item_id: choice.item_id,
            name,
            quantity,
            kind,
            price: price.toFixed(4),
            modifiers: mods,
          });
        }
      };

      unit = unit.plus(modsPrice);

      if (slot.mode === 'fixed') {
        push('included', entry.quantity, new Decimal(0));
      } else if (!v2) {
        const cost = new Decimal(choice.price_delta).times(entry.quantity);

        unit = unit.plus(cost);
        push('swap', entry.quantity, cost);
      } else {
        const extras = extra.get(choiceId) ?? 0;
        const inside = entry.quantity - extras;
        const includedUsed = Math.min(rule.included.get(choiceId) ?? 0, inside);
        const swapped = inside - includedUsed;
        const swapCost = new Decimal(choice.price_delta).times(swapped);
        const extraCost = new Decimal(choice.extra_price ?? 0).times(extras);

        unit = unit.plus(swapCost).plus(extraCost);
        push('included', includedUsed, new Decimal(0));
        push('swap', swapped, swapCost);
        push('extra', extras, extraCost);
      }
    }

    out.push({ slot_id: slot.id, units: parts });
  }

  return {
    unit_price: unit.toFixed(4),
    line_price: unit.times(line.quantity).toFixed(4),
    slots: out,
  };
}
