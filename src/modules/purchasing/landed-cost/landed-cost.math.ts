import Decimal from 'decimal.js';

export interface AllocationWeight {
  id: string;
  weight: Decimal;
}

/*
 * Pure: spreads an amount over the weights (4 decimals); the rounding
 * remainder goes to the heaviest line so the parts add up exactly.
 */
export function allocateByWeight(
  amount: Decimal,
  weights: AllocationWeight[],
): Map<string, Decimal> {
  const result = new Map<string, Decimal>();
  const total = weights.reduce((sum, w) => sum.plus(w.weight), new Decimal(0));

  if (weights.length === 0 || total.lte(0)) return result;

  let assigned = new Decimal(0);
  let heaviest = weights[0];

  for (const w of weights) {
    const part = amount
      .times(w.weight)
      .dividedBy(total)
      .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);

    result.set(w.id, part);
    assigned = assigned.plus(part);

    if (w.weight.gt(heaviest.weight)) heaviest = w;
  }

  const remainder = amount.minus(assigned);

  if (!remainder.isZero()) {
    result.set(
      heaviest.id,
      (result.get(heaviest.id) as Decimal).plus(remainder),
    );
  }

  return result;
}

/*
 * Pure: of the cost allocated to goods of one item, the part that still
 * sits in stock (→ inventory value) and the part whose goods were
 * already used (→ cost of sales). receivedQty = base quantity the
 * receipt lines brought in; onHandQty = the item's stock now.
 */
export function splitStockShare(
  allocated: Decimal,
  receivedQty: Decimal,
  onHandQty: Decimal,
): { toInventory: Decimal; toExpense: Decimal } {
  if (receivedQty.lte(0) || onHandQty.lte(0)) {
    return { toInventory: new Decimal(0), toExpense: allocated };
  }

  const share = Decimal.min(1, onHandQty.dividedBy(receivedQty));
  const toInventory = allocated
    .times(share)
    .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);

  return { toInventory, toExpense: allocated.minus(toInventory) };
}
