import Decimal from 'decimal.js';

/*
 * JoFotara calculation rules (E-INVOICING TECHNICAL GUIDE APPENDIX, 2/21/2024,
 * "Calculation Method"). Pure functions, no I/O.
 *
 *   Invoice line
 *     lineExtensionAmount = ROUND(quantity * unitPrice - discount; 9)
 *     taxAmount (line)    = ROUND((quantity * unitPrice - discount) * taxPercent; 9)
 *     roundingAmount      = ROUND((quantity * unitPrice - discount) + taxAmount; 9)
 *   Invoice
 *     AllowanceCharge.Amount  = Sum(discount of the lines)
 *     TaxAmount               = Sum(taxAmount of the lines)
 *     TaxExclusiveAmount      = ROUND(Sum(quantity * unitPrice); 9)
 *     TaxInclusiveAmount      = Sum(roundingAmount)
 *
 * Special sales tax (invoice type "..3", guide pages 63-68): the special tax
 * of a line is part of the base of the general tax:
 *   general tax = (quantity * unitPrice - discount + specialTax) * percent
 *   roundingAmount = lineExtension + specialTax + general tax
 */

export const JO_DECIMALS = 9;

export type JoCategory = 'S' | 'Z' | 'O';

export interface JoLineInput {
  quantity: Decimal.Value;
  unit_price: Decimal.Value;
  /* discount of the whole line */
  discount: Decimal.Value;
  /* general tax percent, e.g. 16 (0 for Z / O lines) */
  percent: Decimal.Value;
  category: JoCategory;
  /* special tax of the line (0 when none) */
  special_tax: Decimal.Value;
  /* income invoices have no tax at all */
  taxed: boolean;
}

export interface JoLineResult {
  quantity: Decimal;
  unit_price: Decimal;
  percent: Decimal;
  category: JoCategory;
  /* quantity * unitPrice, not rounded */
  gross: Decimal;
  discount: Decimal;
  line_extension: Decimal;
  special_tax: Decimal;
  tax_amount: Decimal;
  rounding_amount: Decimal;
  taxed: boolean;
}

export interface JoTaxGroup {
  category: JoCategory;
  percent: Decimal;
  taxable: Decimal;
  tax: Decimal;
}

export interface JoInvoiceTotals {
  tax_exclusive: Decimal;
  allowance_total: Decimal;
  tax_total: Decimal;
  special_tax_total: Decimal;
  tax_inclusive: Decimal;
  payable: Decimal;
  groups: JoTaxGroup[];
}

export function round9(value: Decimal.Value): Decimal {
  return new Decimal(value).toDecimalPlaces(JO_DECIMALS, Decimal.ROUND_HALF_UP);
}

export function calcJoLine(input: JoLineInput): JoLineResult {
  const quantity = new Decimal(input.quantity);
  const unitPrice = new Decimal(input.unit_price);
  const discount = new Decimal(input.discount);
  const percent = new Decimal(input.percent);
  const special = new Decimal(input.special_tax);
  const gross = quantity.times(unitPrice);
  const lineExtension = round9(gross.minus(discount));
  const taxBase = gross.minus(discount).plus(special);
  const taxAmount = input.taxed
    ? round9(taxBase.times(percent).dividedBy(100))
    : new Decimal(0);
  const roundingAmount = round9(
    gross.minus(discount).plus(special).plus(taxAmount),
  );

  return {
    quantity,
    unit_price: unitPrice,
    percent,
    category: input.category,
    gross,
    discount,
    line_extension: lineExtension,
    special_tax: special,
    tax_amount: taxAmount,
    rounding_amount: roundingAmount,
    taxed: input.taxed,
  };
}

export function calcJoInvoice(lines: JoLineResult[]): JoInvoiceTotals {
  const zero = new Decimal(0);
  const taxExclusive = round9(lines.reduce((s, l) => s.plus(l.gross), zero));
  const allowance = lines.reduce((s, l) => s.plus(l.discount), zero);
  const taxTotal = lines.reduce((s, l) => s.plus(l.tax_amount), zero);
  const specialTotal = lines.reduce((s, l) => s.plus(l.special_tax), zero);
  const taxInclusive = lines.reduce((s, l) => s.plus(l.rounding_amount), zero);
  const byKey = new Map<string, JoTaxGroup>();

  for (const line of lines) {
    if (!line.taxed) continue;

    const key = `${line.category}|${line.percent.toFixed(9)}`;
    const group = byKey.get(key) ?? {
      category: line.category,
      percent: line.percent,
      taxable: zero,
      tax: zero,
    };

    group.taxable = group.taxable
      .plus(line.line_extension)
      .plus(line.special_tax);
    group.tax = group.tax.plus(line.tax_amount);
    byKey.set(key, group);
  }

  return {
    tax_exclusive: taxExclusive,
    allowance_total: allowance,
    tax_total: taxTotal,
    special_tax_total: specialTotal,
    tax_inclusive: taxInclusive,
    payable: taxInclusive,
    groups: [...byKey.values()],
  };
}

/*
 * Amount text: at least 2 decimals, at most 9, no trailing zeros beyond the
 * second ("64.00", "4.48", "0.123456789"). Never exponent notation.
 */
export function formatAmount(value: Decimal.Value, minDecimals = 2): string {
  const fixed = round9(value).toFixed(JO_DECIMALS);
  const dot = fixed.indexOf('.');
  let end = fixed.length;

  while (end > dot + 1 + minDecimals && fixed.charAt(end - 1) === '0') {
    end -= 1;
  }

  return fixed.slice(0, end);
}
