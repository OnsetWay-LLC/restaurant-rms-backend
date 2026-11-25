import Decimal from 'decimal.js';

/*
 * ZATCA amount rules for a simplified / standard invoice (XML implementation
 * standard, EN 16931 business rules as ZATCA applies them):
 *
 *   - every amount of the document is rounded half up to 2 decimals, the
 *     rounding happens on the final figure of each level, not inside;
 *   - line net      = qty x unit price - line discount           (2 dp)
 *   - line VAT      = line net x rate / 100                      (2 dp)
 *   - line total    = line net + line VAT                        (RoundingAmount)
 *   - category VAT  = SUM(line nets of the category) x rate / 100 (2 dp) - BR-CO-17
 *   - invoice VAT   = SUM(category VAT)
 *   - tax exclusive = SUM(line nets) - document allowances (none here)
 *   - tax inclusive = tax exclusive + invoice VAT; payable = inclusive - prepaid
 *
 * The unit price is written with at most 4 decimals (PRICE_DECIMALS) and the
 * quantity with 6, so the figures that are rounded are exactly the figures in
 * the XML. Pure functions.
 */

export const MONEY_DECIMALS = 2;
export const PRICE_DECIMALS = 4;
export const QTY_DECIMALS = 6;

export type SaCategory = 'S' | 'Z' | 'E';

export interface SaLineInput {
  quantity: Decimal.Value;
  unit_price: Decimal.Value;
  /* the discount of the whole line, net */
  discount: Decimal.Value;
  category: SaCategory;
  /* percent, e.g. 15; 0 for Z / E */
  percent: Decimal.Value;
}

export interface SaLineResult {
  quantity: Decimal;
  unit_price: Decimal;
  discount: Decimal;
  line_extension: Decimal;
  tax: Decimal;
  line_total: Decimal;
  category: SaCategory;
  percent: Decimal;
}

export interface SaTaxGroup {
  category: SaCategory;
  percent: Decimal;
  taxable: Decimal;
  tax: Decimal;
}

export interface SaTotals {
  line_extension: Decimal;
  allowance_total: Decimal;
  tax_exclusive: Decimal;
  tax_total: Decimal;
  tax_inclusive: Decimal;
  prepaid: Decimal;
  payable: Decimal;
  groups: SaTaxGroup[];
}

export function round(value: Decimal.Value, decimals: number): Decimal {
  return new Decimal(value).toDecimalPlaces(decimals, Decimal.ROUND_HALF_UP);
}

export function calcSaLine(input: SaLineInput): SaLineResult {
  const quantity = round(input.quantity, QTY_DECIMALS);
  const unitPrice = round(input.unit_price, PRICE_DECIMALS);
  const discount = round(input.discount, MONEY_DECIMALS);
  const percent = new Decimal(input.percent);
  const lineExtension = round(
    quantity.times(unitPrice).minus(discount),
    MONEY_DECIMALS,
  );
  const tax =
    input.category === 'S'
      ? round(lineExtension.times(percent).div(100), MONEY_DECIMALS)
      : new Decimal(0);

  return {
    quantity,
    unit_price: unitPrice,
    discount,
    line_extension: lineExtension,
    tax,
    line_total: lineExtension.plus(tax),
    category: input.category,
    percent: input.category === 'S' ? percent : new Decimal(0),
  };
}

export function calcSaInvoice(lines: SaLineResult[]): SaTotals {
  const zero = new Decimal(0);
  const lineExtension = lines.reduce(
    (sum, l) => sum.plus(l.line_extension),
    zero,
  );
  const byKey = new Map<string, SaTaxGroup>();

  for (const line of lines) {
    const key = `${line.category}|${line.percent.toFixed(MONEY_DECIMALS)}`;
    const group = byKey.get(key) ?? {
      category: line.category,
      percent: line.percent,
      taxable: zero,
      tax: zero,
    };

    group.taxable = group.taxable.plus(line.line_extension);
    byKey.set(key, group);
  }

  const groups = [...byKey.values()].map((g) => ({
    ...g,
    tax:
      g.category === 'S'
        ? round(g.taxable.times(g.percent).div(100), MONEY_DECIMALS)
        : zero,
  }));
  const taxTotal = groups.reduce((sum, g) => sum.plus(g.tax), zero);
  const taxExclusive = lineExtension;
  const taxInclusive = taxExclusive.plus(taxTotal);

  return {
    line_extension: lineExtension,
    allowance_total: zero,
    tax_exclusive: taxExclusive,
    tax_total: taxTotal,
    tax_inclusive: taxInclusive,
    prepaid: zero,
    payable: taxInclusive,
    groups,
  };
}

/* "12.30" */
export function formatMoney(value: Decimal.Value): string {
  return round(value, MONEY_DECIMALS).toFixed(MONEY_DECIMALS);
}

/* at least 2, at most 4 decimals: "8.70", "8.6957" */
export function formatPrice(value: Decimal.Value): string {
  const fixed = round(value, PRICE_DECIMALS).toFixed(PRICE_DECIMALS);
  const dot = fixed.indexOf('.');
  let end = fixed.length;

  while (end > dot + 1 + MONEY_DECIMALS && fixed.charAt(end - 1) === '0')
    end -= 1;

  return fixed.slice(0, end);
}

/* "2.000000" */
export function formatQuantity(value: Decimal.Value): string {
  return round(value, QTY_DECIMALS).toFixed(QTY_DECIMALS);
}
