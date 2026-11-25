import Decimal from 'decimal.js';

import type { NeutralLine, NeutralTaxCategory } from '../adapter.types';

/*
 * Egypt (ETA) - amounts and tax mapping. Pure functions.
 *
 * ETA tax types [OFF: https://sdk.invoicing.eta.gov.eg/codes/tax-types/]:
 *   T1 VAT with the subtypes V001..V010
 *      V001 exports, V002 exports to free zones, V003 exempt goods or services,
 *      V004 not subject to tax, V009 general item sales, V010 other rates ...
 * Precision [OFF: Invoice v1.0 / Receipt v1.2 pages]: invoice amounts up to 5
 * decimals, a receipt taxableItem amount has a precision of 2.
 *
 * Line (invoice):
 *   salesTotal = quantity x unit price
 *   netTotal   = salesTotal - discount
 *   VAT        = netTotal x rate / 100
 *   total      = netTotal + VAT
 */

export const EG_MONEY_DP = 5;
export const EG_RECEIPT_TAX_DP = 2;

export const EG_VAT = 'T1';
export const EG_VAT_SUBTYPES: readonly string[] = [
  'V001',
  'V002',
  'V003',
  'V004',
  'V005',
  'V006',
  'V007',
  'V008',
  'V009',
  'V010',
];

export interface EgTaxRules {
  /* the standard VAT rate (percent), 14 */
  standard_rate: string;
  /* subtype of a line taxed at the standard rate (V009 general item sales) */
  standard_subtype: string;
  /* subtype of a line taxed at another positive rate (V010 other rates) */
  other_rate_subtype: string;
  zero_rated_subtype: string;
  exempt_subtype: string;
}

export const DEFAULT_TAX_RULES: EgTaxRules = {
  standard_rate: '14',
  standard_subtype: 'V009',
  other_rate_subtype: 'V010',
  zero_rated_subtype: 'V001',
  exempt_subtype: 'V003',
};

export interface EgTaxItem {
  tax_type: string;
  sub_type: string;
  rate: Decimal;
  amount: Decimal;
}

export interface EgLineCalc {
  quantity: Decimal;
  unit_price: Decimal;
  sales_total: Decimal;
  discount: Decimal;
  net_total: Decimal;
  tax: EgTaxItem;
  total: Decimal;
}

export interface EgTaxTotal {
  tax_type: string;
  amount: Decimal;
}

export interface EgTotals {
  sales_total: Decimal;
  discount_total: Decimal;
  net_total: Decimal;
  tax_totals: EgTaxTotal[];
  tax_total: Decimal;
  total: Decimal;
}

export function round(value: Decimal.Value, dp: number): Decimal {
  return new Decimal(value).toDecimalPlaces(dp, Decimal.ROUND_HALF_UP);
}

/* a JS number that prints with the shortest text (no trailing zeros), at most `dp` decimals */
export function toNumber(
  value: Decimal.Value,
  dp: number = EG_MONEY_DP,
): number {
  return round(value, dp).toNumber();
}

/* decimal string for BuiltDocument.totals */
export function amountText(value: Decimal.Value): string {
  return round(value, EG_MONEY_DP).toFixed(EG_MONEY_DP);
}

export function taxItemFor(
  category: NeutralTaxCategory,
  ratePercent: string,
  net: Decimal,
  rules: EgTaxRules,
  taxDp: number,
): EgTaxItem {
  if (category === 'zero_rated') {
    return {
      tax_type: EG_VAT,
      sub_type: rules.zero_rated_subtype,
      rate: new Decimal(0),
      amount: new Decimal(0),
    };
  }

  if (category === 'exempt') {
    return {
      tax_type: EG_VAT,
      sub_type: rules.exempt_subtype,
      rate: new Decimal(0),
      amount: new Decimal(0),
    };
  }

  const rate = new Decimal(ratePercent || '0');
  const isStandard = rate.eq(rules.standard_rate);

  return {
    tax_type: EG_VAT,
    sub_type: isStandard ? rules.standard_subtype : rules.other_rate_subtype,
    rate,
    amount: round(net.times(rate).dividedBy(100), taxDp),
  };
}

export function calcEgLine(
  line: NeutralLine,
  rules: EgTaxRules,
  taxDp: number,
): EgLineCalc {
  const quantity = round(line.quantity, EG_MONEY_DP);
  const unitPrice = round(line.unit_price, EG_MONEY_DP);
  const salesTotal = round(quantity.times(unitPrice), EG_MONEY_DP);
  const discount = round(line.discount_amount || '0', EG_MONEY_DP);
  const netTotal = round(salesTotal.minus(discount), EG_MONEY_DP);
  const tax = taxItemFor(
    line.tax_category,
    line.tax_rate,
    netTotal,
    rules,
    taxDp,
  );

  return {
    quantity,
    unit_price: unitPrice,
    sales_total: salesTotal,
    discount,
    net_total: netTotal,
    tax,
    total: round(netTotal.plus(tax.amount), EG_MONEY_DP),
  };
}

export function calcEgTotals(lines: EgLineCalc[]): EgTotals {
  const zero = new Decimal(0);
  const byType = new Map<string, Decimal>();

  for (const line of lines) {
    byType.set(
      line.tax.tax_type,
      (byType.get(line.tax.tax_type) ?? zero).plus(line.tax.amount),
    );
  }

  const taxTotals = [...byType.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([taxType, amount]) => ({
      tax_type: taxType,
      amount: round(amount, EG_MONEY_DP),
    }));
  const sum = (pick: (l: EgLineCalc) => Decimal): Decimal =>
    round(
      lines.reduce((s, l) => s.plus(pick(l)), zero),
      EG_MONEY_DP,
    );

  return {
    sales_total: sum((l) => l.sales_total),
    discount_total: sum((l) => l.discount),
    net_total: sum((l) => l.net_total),
    tax_totals: taxTotals,
    tax_total: round(
      taxTotals.reduce((s, t) => s.plus(t.amount), zero),
      EG_MONEY_DP,
    ),
    total: sum((l) => l.total),
  };
}
