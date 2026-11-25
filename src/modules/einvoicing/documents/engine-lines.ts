import Decimal from 'decimal.js';

import type {
  NeutralLine,
  NeutralTaxCategory,
} from '../adapters/adapter.types';

/*
 * The restaurant tax engine (TAX module) gives every sale line: the net
 * amount after the discount, the service charge, and ONE sales tax figure
 * that covers both the item and (when taxable) the service charge. An
 * e-invoice wants tax exclusive prices, one tax category per line and no
 * service charge column, so:
 *
 *   - the item line keeps the engine net amount; its unit price is the net
 *     amount plus the discount (converted to net when prices include tax)
 *     divided by the quantity;
 *   - the service charge becomes synthetic lines, one per tax category/rate,
 *     carrying their share of the tax.
 *
 * Pure functions, unit tested.
 */

export interface EngineSource {
  name: string;
  /* quantity / unit price / discount as they were on the sale line */
  quantity: string;
  unit_price: string;
  discount_amount: string;
  /* engine figures of the FULL sale line; gross_amount may be unknown */
  gross_amount: string | null;
  net_amount: string;
  exempted_tax_amount: string;
  tax_treatment: string;
  rate: string;
}

/* the part of the sale line that goes on this document (all of it for an invoice) */
export interface EngineShare {
  quantity: string;
  net: string;
  /* the whole sales tax of the share: item tax + service charge tax */
  tax: string;
  service_charge: string;
  /* X5: the special tax of the share (sales tax is charged on net + special); absent = 0 */
  special_tax?: string;
}

export interface ServiceDraft {
  category: NeutralTaxCategory;
  rate: string;
  amount: Decimal;
  tax: Decimal;
}

export interface EngineLineResult {
  line: Omit<NeutralLine, 'line_no'>;
  service: ServiceDraft | null;
}

const ZERO = new Decimal(0);

function d(value: string | null | undefined): Decimal {
  return new Decimal(value ?? '0');
}

function r9(value: Decimal): string {
  return value.toDecimalPlaces(9, Decimal.ROUND_HALF_UP).toFixed(9);
}

export function categoryOf(
  treatment: string,
  rate: Decimal,
  exemptedTax: Decimal,
): NeutralTaxCategory {
  if (treatment === 'exempt' || exemptedTax.gt(0)) return 'exempt';
  if (treatment === 'zero_rated' || rate.lte(0)) return 'zero_rated';

  return 'standard';
}

export function engineLineToNeutral(
  src: EngineSource,
  share: EngineShare,
  unitCode: string,
): EngineLineResult {
  const quantity = d(share.quantity);
  const net = d(share.net);
  const tax = d(share.tax);
  const charge = d(share.service_charge);
  const special = d(share.special_tax);
  const rate = d(src.rate);
  const netFull = d(src.net_amount);
  const discountFull = d(src.discount_amount);
  const grossFull = src.gross_amount
    ? d(src.gross_amount)
    : d(src.quantity).times(src.unit_price).minus(discountFull);
  /* < 1 when the price includes tax: the discount is then a gross figure */
  const toNet =
    grossFull.gt(0) && netFull.gt(0) ? netFull.div(grossFull) : new Decimal(1);
  const portion = netFull.gt(0) ? net.div(netFull) : ZERO;
  const discount = discountFull.times(toNet).times(portion);
  const beforeDiscount = net.plus(discount);
  const unitPrice = quantity.gt(0) ? beforeDiscount.div(quantity) : ZERO;
  let category = categoryOf(
    src.tax_treatment,
    rate,
    d(src.exempted_tax_amount),
  );

  /* a taxable rate with no tax charged can only be an exemption */
  if (category === 'standard' && tax.lte(0) && net.gt(0)) category = 'exempt';

  let itemTax = ZERO;
  let chargeTax = ZERO;

  if (category === 'standard') {
    itemTax = tax;

    if (charge.gt(0)) {
      const computed = net
        .plus(special)
        .times(rate)
        .div(100)
        .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);

      itemTax = Decimal.min(computed, tax);
      chargeTax = tax.minus(itemTax);
    }
  }

  const line: Omit<NeutralLine, 'line_no'> = {
    name: src.name,
    quantity: quantity.toFixed(4),
    unit_code: unitCode,
    unit_price: r9(unitPrice),
    discount_amount: r9(discount),
    tax_category: category,
    tax_rate: category === 'standard' ? rate.toFixed(4) : '0',
    special_tax_amount: special.isZero() ? '0' : special.toFixed(4),
    source_net_amount: net.toFixed(4),
    source_tax_amount: itemTax.toFixed(4),
    is_service_charge: false,
  };

  if (charge.lte(0)) return { line, service: null };

  /* a service charge that carries no tax is shown as exempt on a taxable item */
  const serviceCategory: NeutralTaxCategory =
    category === 'standard' && chargeTax.lte(0) ? 'exempt' : category;

  return {
    line,
    service: {
      category: serviceCategory,
      rate: serviceCategory === 'standard' ? rate.toFixed(4) : '0',
      amount: charge,
      tax: chargeTax,
    },
  };
}

/* one synthetic service charge line per (category, rate), numbered after the items */
export function serviceChargeLines(
  drafts: ServiceDraft[],
  label: string,
  firstLineNo: number,
  unitCode: string,
): NeutralLine[] {
  const groups = new Map<string, ServiceDraft>();

  for (const draft of drafts) {
    const key = `${draft.category}|${draft.rate}`;
    const found = groups.get(key);

    if (found) {
      found.amount = found.amount.plus(draft.amount);
      found.tax = found.tax.plus(draft.tax);
    } else {
      groups.set(key, { ...draft });
    }
  }

  return [...groups.values()].map((g, index) => ({
    line_no: firstLineNo + index,
    name: label,
    quantity: '1.0000',
    unit_code: unitCode,
    unit_price: r9(g.amount),
    discount_amount: '0.000000000',
    tax_category: g.category,
    tax_rate: g.category === 'standard' ? g.rate : '0',
    special_tax_amount: '0',
    source_net_amount: g.amount.toFixed(4),
    source_tax_amount: g.tax.toFixed(4),
    is_service_charge: true,
  }));
}

/* the free-text name of a sale line with its modifiers, at most 200 characters */
export function lineName(name: string, modifiers: string[]): string {
  const text =
    modifiers.length > 0 ? `${name} (${modifiers.join(', ')})` : name;

  return text.length > 200 ? `${text.slice(0, 197)}...` : text;
}
