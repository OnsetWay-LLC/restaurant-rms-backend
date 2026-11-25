import Decimal from 'decimal.js';

import type { BranchMenuCombo } from '../menu/menu-combos.types';

import type { QuoteIssue } from './drc.types';

export interface ComboSelection {
  slot_id: string;
  item_id: string;
}

export interface ComboComponent {
  slot_id: string;
  item_id: string;
  name: string;
  price_delta: string;
}

export interface ComboPricing {
  unit_price: Decimal;
  components: ComboComponent[];
}

/*
 * N8_MISC / FR-DRC-005 (combos in the cart) - pure pricing and validation of
 * one combo against the branch menu: the combo price (branch / channel /
 * base, already resolved by the menu service) plus the price delta of every
 * selected slot item. Each slot needs between min_select and max_select
 * picks, all from the slot's own available items. Issues are appended to
 * `issues` (the quote shows them, checkout refuses them).
 */
export function priceCombo(
  combo: BranchMenuCombo,
  selections: ComboSelection[],
  issues: QuoteIssue[],
  lineId: string,
): ComboPricing | null {
  const before = issues.length;

  if (!combo.available || combo.price === null) {
    issues.push({
      line_id: lineId,
      code: 'DRC_COMBO_UNAVAILABLE',
      message: 'This combo is not available now.',
      combo_id: combo.id,
    });

    return null;
  }

  let unit = new Decimal(combo.price);
  const components: ComboComponent[] = [];

  for (const selection of selections) {
    if (!combo.slots.some((slot) => slot.id === selection.slot_id)) {
      issues.push({
        line_id: lineId,
        code: 'DRC_COMBO_SELECTION_INVALID',
        message: 'A selection does not belong to this combo.',
        slot_id: selection.slot_id,
      });
    }
  }

  for (const slot of combo.slots) {
    const picked = selections.filter(
      (selection) => selection.slot_id === slot.id,
    );

    if (picked.length < slot.min_select || picked.length > slot.max_select) {
      issues.push({
        line_id: lineId,
        code: 'DRC_COMBO_SLOT_COUNT',
        message: `Choose between ${slot.min_select} and ${slot.max_select} item(s) for "${slot.name}".`,
        slot_id: slot.id,
        min_select: slot.min_select,
        max_select: slot.max_select,
      });
    }

    for (const pick of picked) {
      const entry = slot.items.find(
        (candidate) => candidate.item_id === pick.item_id,
      );

      if (!entry || !entry.available) {
        issues.push({
          line_id: lineId,
          code: 'DRC_COMBO_ITEM_UNAVAILABLE',
          message: 'A selected combo item is not available.',
          slot_id: slot.id,
          item_id: pick.item_id,
        });
        continue;
      }

      unit = unit.plus(entry.price_delta);
      components.push({
        slot_id: slot.id,
        item_id: entry.item_id,
        name: entry.name,
        price_delta: new Decimal(entry.price_delta).toFixed(4),
      });
    }
  }

  return issues.length === before && components.length > 0
    ? { unit_price: unit, components }
    : null;
}
