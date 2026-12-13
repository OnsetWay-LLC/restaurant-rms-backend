import { Injectable, UnprocessableEntityException } from '@nestjs/common';
import Decimal from 'decimal.js';

import { checkMealLine, priceMealLine } from './menu-combo-meals';
import type {
  MealLineInput,
  MealPrice,
  MealSlotView,
  PresetModifier,
} from './menu-combo-meals';
import type {
  BranchMenu,
  BranchMenuCategory,
  BranchMenuCombo,
  BranchMenuItem,
  BranchMenuModifierGroup,
} from './menu-combos.types';

function findItem(
  categories: BranchMenuCategory[],
  id: string,
): BranchMenuItem | null {
  for (const category of categories) {
    const hit = category.items.find((i) => i.id === id);

    if (hit) return hit;

    const deeper = findItem(category.children, id);

    if (deeper) return deeper;
  }

  return null;
}

export interface MealModifierRow {
  group_id: string;
  option_id: string;
  group_name: string;
  name: string;
  names: unknown;
  price_delta: string;
}

/* one component line to insert (per meal; the caller multiplies by the meal quantity) */
export interface MealComponent {
  slot_id: string;
  choice_id: string;
  item: {
    id: string;
    name: string;
    names: unknown;
    sku: string | null;
  };
  quantity: number;
  /* preset modifiers first, then the customer's own */
  modifiers: MealModifierRow[];
}

export interface ResolvedMeal {
  combo: {
    id: string;
    name: string;
    names: unknown;
    tax_group_code: string | null;
    price_source: string;
  };
  quantity: number;
  price: MealPrice;
  components: MealComponent[];
  /* what is stored on the carrier line (and shown on receipts) */
  snapshot: Record<string, unknown>;
}

export interface MealInput {
  combo_id: string;
  quantity: number;
  combo?: { slots: MealLineInput['slots'] };
}

function modifierRows(
  groups: BranchMenuModifierGroup[],
  picks: { group_id: string; option_id: string }[],
): MealModifierRow[] {
  const rows: MealModifierRow[] = [];

  for (const pick of picks) {
    const group = groups.find((g) => g.id === pick.group_id);
    const option = group?.options.find((o) => o.id === pick.option_id);

    if (group && option) {
      rows.push({
        group_id: group.id,
        option_id: option.id,
        group_name: group.name,
        name: option.name,
        names: option.names,
        price_delta: option.price_delta,
      });
    }
  }

  return rows;
}

/*
 * E8/E9: turns a meal line sent by any channel into checked, priced components.
 * The menu is the branch menu of the order's channel (already built by the
 * caller), so availability, prices and modifier groups are the ones the guest saw.
 */
@Injectable()
export class MenuMealService {
  private fail(details: Record<string, unknown>[]): never {
    throw new UnprocessableEntityException({
      code: 'MNU_COMBO_INVALID',
      message: 'The meal selection is not valid.',
      details,
    });
  }

  resolve(menu: BranchMenu, input: MealInput): ResolvedMeal {
    const body = input.combo as { slots?: unknown } | undefined;

    if (
      !Number.isInteger(input.quantity) ||
      input.quantity < 1 ||
      !body ||
      !Array.isArray(body.slots)
    ) {
      return this.fail([{ code: 'invalid_shape' }]);
    }

    const combo: BranchMenuCombo | undefined = menu.combos.find(
      (c) => c.id === input.combo_id,
    );

    if (!combo) return this.fail([{ code: 'unknown_combo' }]);

    if (!combo.available || combo.price === null) {
      return this.fail([
        {
          code: 'combo_unavailable',
          reason: combo.unavailable_reason ?? 'price_missing',
        },
      ]);
    }

    const items = new Map<string, BranchMenuItem | null>();
    const itemOf = (id: string): BranchMenuItem | null => {
      if (!items.has(id)) items.set(id, findItem(menu.categories, id));

      return items.get(id) ?? null;
    };
    const slots: MealSlotView[] = combo.slots.map((slot) => ({
      id: slot.id,
      mode: slot.mode,
      included: slot.included,
      max_extra: slot.max_extra,
      min_select: slot.min_select,
      max_select: slot.max_select,
      items: slot.items.map((row) => ({
        choice_id: row.choice_id,
        item_id: row.item_id,
        name: row.name,
        price_delta: row.price_delta,
        extra_price: row.extra_price,
        preset_modifiers: row.preset_modifiers,
        available: row.available,
        modifier_groups: row.modifier_groups.map((g) => ({
          id: g.id,
          options: g.options.map((o) => ({
            id: o.id,
            price_delta: o.price_delta,
          })),
        })),
      })),
    }));
    const line: MealLineInput = {
      quantity: input.quantity,
      slots: body.slots as MealLineInput['slots'],
    };
    const issues = checkMealLine(slots, line);

    if (issues.length > 0) return this.fail(issues);

    const price = priceMealLine(combo.price, slots, line);
    const components: MealComponent[] = [];

    for (const slot of line.slots) {
      const view = combo.slots.find((s) => s.id === slot.slot_id);

      for (const unit of slot.units) {
        const choice = view?.items.find((i) => i.choice_id === unit.choice_id);
        const item = choice ? itemOf(choice.item_id) : null;

        if (!choice || !item) {
          return this.fail([
            {
              code: 'unknown_choice',
              slot_id: slot.slot_id,
              choice_id: unit.choice_id,
            },
          ]);
        }

        const presets: PresetModifier[] = choice.preset_modifiers;

        components.push({
          slot_id: slot.slot_id,
          choice_id: unit.choice_id,
          item: {
            id: item.id,
            name: item.name,
            names: item.names,
            sku: item.sku,
          },
          quantity: unit.quantity,
          modifiers: [
            ...modifierRows(item.modifier_groups, presets),
            ...modifierRows(item.modifier_groups, unit.modifiers ?? []),
          ],
        });
      }
    }

    const snapshot = {
      combo_id: combo.id,
      name: combo.name,
      names: combo.names,
      quantity: input.quantity,
      unit_price: price.unit_price,
      price: price.line_price,
      slots: price.slots.map((s) => ({
        slot_id: s.slot_id,
        name: combo.slots.find((x) => x.id === s.slot_id)?.name ?? null,
        units: s.units,
      })),
    };

    return {
      combo: {
        id: combo.id,
        name: combo.name,
        names: combo.names,
        tax_group_code: combo.tax_group_code,
        price_source: combo.price_source,
      },
      quantity: input.quantity,
      price,
      components,
      snapshot,
    };
  }

  /* the sum of a meal price as Decimal (helper for callers that compare totals) */
  total(meal: ResolvedMeal): Decimal {
    return new Decimal(meal.price.line_price);
  }
}
