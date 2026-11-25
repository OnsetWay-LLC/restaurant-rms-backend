import Decimal from 'decimal.js';

export const ZERO = new Decimal(0);

/* ROUND_HALF_UP to the currency scale (B6); never touches the global config */
export function roundMoney(value: Decimal, scale: number): Decimal {
  return value.toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);
}

export function money4(value: Decimal): string {
  return value.toFixed(4);
}

export function minDecimal(a: Decimal, b: Decimal): Decimal {
  return a.lt(b) ? a : b;
}

export function maxDecimal(a: Decimal, b: Decimal): Decimal {
  return a.gt(b) ? a : b;
}

/*
 * Largest-remainder split (FR-PRM-003): spreads `total` over the weights so
 * that the parts add up to `total` exactly, at the given scale. A part never
 * goes above its weight when the total is not above the sum of the weights.
 */
export function allocate(
  total: Decimal,
  weights: Decimal[],
  scale: number,
): Decimal[] {
  const count = weights.length;
  const parts: Decimal[] = weights.map(() => new Decimal(0));

  if (count === 0 || total.lte(0)) return parts;

  const sum = weights.reduce((acc, w) => acc.plus(w), new Decimal(0));

  if (sum.lte(0)) return parts;

  const unit = new Decimal(1).div(new Decimal(10).pow(scale));
  const fractions: { index: number; fraction: Decimal }[] = [];
  let given = new Decimal(0);

  weights.forEach((weight, index) => {
    const raw = total.times(weight).div(sum);
    const floored = raw.toDecimalPlaces(scale, Decimal.ROUND_DOWN);

    parts[index] = floored;
    given = given.plus(floored);
    fractions.push({ index, fraction: raw.minus(floored) });
  });

  let leftover = total.minus(given).div(unit).toDecimalPlaces(0);

  fractions.sort((a, b) => {
    const diff = b.fraction.comparedTo(a.fraction);

    return diff !== 0 ? diff : a.index - b.index;
  });

  let cursor = 0;

  while (leftover.gt(0) && fractions.length > 0) {
    const target = fractions[cursor % fractions.length];

    parts[target.index] = parts[target.index].plus(unit);
    leftover = leftover.minus(1);
    cursor += 1;
  }

  return parts;
}
