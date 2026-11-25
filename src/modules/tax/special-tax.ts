import Decimal from 'decimal.js';

/*
 * X5 - special tax (الضريبة الخاصة) of ONE sale line. Pure functions.
 *
 * The configuration is the one of the tax return (tax_special_groups,
 * dated tax_special_group_rates, tax_special_item_tags):
 *   - 'specific'   : a fixed amount PER UNIT  -> special = quantity x rate
 *   - 'ad_valorem' : a percentage of the net  -> special = net x rate / 100
 * It applies to SALES only; the purchasing documents never call this.
 *
 * Sales tax is then computed on (net + special [+ service charge when the
 * service charge is taxable]) x rate. The special tax is NOT reduced by a
 * discount (a fixed amount per unit) and it is not part of the service
 * charge base.
 */
export interface SpecialRule {
  group_code: string;
  calc_method: 'specific' | 'ad_valorem';
  /* amount per unit ('specific') or percent ('ad_valorem') */
  rate: string;
}

export interface SpecialLineInput {
  rule: SpecialRule;
  quantity: Decimal;
  /* quantity x unit price - discount (what the customer is charged before taxes when prices exclude tax) */
  gross: Decimal;
  /* the sales tax rate as a fraction (0.16) */
  salesRate: Decimal;
  /* false for an exempt group: no sales tax on the line */
  taxable: boolean;
  inclusive: boolean;
}

export interface SpecialLineResult {
  net: Decimal;
  special: Decimal;
  /* sales tax on (net + special), service charge tax excluded */
  itemTax: Decimal;
}

const ZERO = new Decimal(0);

function d4(value: Decimal): Decimal {
  return value.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
}

/*
 * Exclusive prices (the usual case, and the receipt of the owner):
 *   net = gross; special = f(quantity, net); tax = (net + special) x r.
 * Inclusive prices: the shelf price already contains the special tax and the
 * sales tax, so  gross = (net + special) x (1 + r)  and the net is what is left:
 *   specific   : net = gross / (1 + r) - quantity x rate
 *   ad valorem : net = gross / ((1 + r) x (1 + s))
 * The caller rejects a negative net (SPECIAL_TAX_EXCEEDS_PRICE).
 */
export function splitSpecialLine(input: SpecialLineInput): SpecialLineResult {
  const { rule, quantity, gross, salesRate, taxable, inclusive } = input;
  const r = taxable ? salesRate : ZERO;
  const rate = new Decimal(rule.rate);
  const s = rule.calc_method === 'ad_valorem' ? rate.dividedBy(100) : ZERO;

  if (!inclusive) {
    const net = gross;
    const special =
      rule.calc_method === 'specific'
        ? d4(quantity.times(rate))
        : d4(net.times(s));
    const itemTax = r.gt(0) ? d4(net.plus(special).times(r)) : ZERO;

    return { net, special, itemTax };
  }

  if (rule.calc_method === 'specific') {
    const special = d4(quantity.times(rate));
    const base = r.gt(0) ? gross.dividedBy(r.plus(1)) : gross;
    const net = d4(base.minus(special));
    const itemTax = r.gt(0) ? gross.minus(net).minus(special) : ZERO;

    return { net, special, itemTax };
  }

  const net = d4(gross.dividedBy(r.plus(1).times(s.plus(1))));
  const special = d4(net.times(s));
  const itemTax = r.gt(0) ? gross.minus(net).minus(special) : ZERO;

  return { net, special, itemTax };
}
