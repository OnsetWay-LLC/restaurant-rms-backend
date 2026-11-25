import Decimal from 'decimal.js';

import type { NeutralLine } from '../adapters/adapter.types';

/*
 * Pure helpers for credit notes (no database). Used by the mapper when a
 * refund has no usable line shares (a refund by AMOUNT without lines):
 *
 *   proportionalShares   spreads the refund over the lines of the original
 *                        sale in proportion, tax and service charge included;
 *                        the last share absorbs the rounding so that the
 *                        shares add up to the refund exactly.
 *   adjustmentLine       the last resort: ONE "refund adjustment" line with
 *                        the net, and the tax split taken from the refund.
 *   cumulativeCheck      several credit notes of one invoice never add up to
 *                        more than the invoice (plus the authority rounding).
 */

export interface SaleLineFigures {
  id: string;
  quantity: string;
  net: string;
  /* the whole sales tax of the line (item + service charge tax) */
  tax: string;
  service_charge: string;
}

export interface LineShare {
  line_id: string;
  quantity: string;
  net: string;
  tax: string;
  charge: string;
}

const ZERO = new Decimal(0);

function d(value: string | null | undefined): Decimal {
  return new Decimal(value ?? '0');
}

/* refund / invoice total, never above 1 and never below 0 */
export function refundRatio(
  refundTotal: string,
  invoiceTotal: string,
): Decimal {
  const invoice = d(invoiceTotal);

  if (invoice.lte(0)) return ZERO;

  return Decimal.min(
    new Decimal(1),
    Decimal.max(ZERO, d(refundTotal).div(invoice)),
  );
}

export function proportionalShares(
  lines: SaleLineFigures[],
  refundTotal: string,
  invoiceTotal: string,
): LineShare[] {
  const ratio = refundRatio(refundTotal, invoiceTotal);
  const shares: LineShare[] = lines.map((line) => ({
    line_id: line.id,
    quantity: d(line.quantity)
      .times(ratio)
      .toDecimalPlaces(4, Decimal.ROUND_HALF_UP)
      .toFixed(4),
    net: d(line.net)
      .times(ratio)
      .toDecimalPlaces(4, Decimal.ROUND_HALF_UP)
      .toFixed(4),
    tax: d(line.tax)
      .times(ratio)
      .toDecimalPlaces(4, Decimal.ROUND_HALF_UP)
      .toFixed(4),
    charge: d(line.service_charge)
      .times(ratio)
      .toDecimalPlaces(4, Decimal.ROUND_HALF_UP)
      .toFixed(4),
  }));

  if (shares.length === 0) return shares;

  const sum = shares.reduce(
    (s, x) => s.plus(x.net).plus(x.tax).plus(x.charge),
    new Decimal(0),
  );
  const diff = d(refundTotal).minus(sum);

  /* the rounding goes on the biggest share, like the POS refund does on its last line */
  if (!diff.isZero()) {
    let target = 0;

    for (let index = 1; index < shares.length; index += 1) {
      if (d(shares[index].net).gt(d(shares[target].net))) target = index;
    }

    shares[target].net = d(shares[target].net).plus(diff).toFixed(4);
  }

  return shares;
}

/* nearest whole percent when the computed rate is within 0.25 of it */
export function snapRate(rate: Decimal): string {
  const whole = rate.toDecimalPlaces(0, Decimal.ROUND_HALF_UP);

  return rate.minus(whole).abs().lte('0.25')
    ? whole.toFixed(4)
    : rate.toFixed(4);
}

export function adjustmentLine(input: {
  lineNo: number;
  label: string;
  unitCode: string;
  net: string;
  tax: string;
}): NeutralLine {
  const net = d(input.net);
  const tax = d(input.tax);
  const taxable = net.gt(0) && tax.gt(0);

  return {
    line_no: input.lineNo,
    name: input.label,
    quantity: '1.0000',
    unit_code: input.unitCode,
    unit_price: net.toDecimalPlaces(9, Decimal.ROUND_HALF_UP).toFixed(9),
    discount_amount: '0.000000000',
    tax_category: taxable ? 'standard' : 'exempt',
    tax_rate: taxable ? snapRate(tax.div(net).times(100)) : '0',
    special_tax_amount: '0',
    source_net_amount: net.toFixed(4),
    source_tax_amount: tax.toFixed(4),
    is_service_charge: false,
  };
}

export interface CumulativeResult {
  ok: boolean;
  /* what can still be credited (never below 0) */
  remaining: string;
}

/*
 * previous = credit notes already counted against the original (not cancelled),
 * this = the credit note being built, original = the invoice total.
 */
export function cumulativeCheck(
  originalTotal: string,
  previousTotal: string,
  thisTotal: string,
  tolerance: string,
): CumulativeResult {
  const left = d(originalTotal).minus(d(previousTotal));
  const ok = d(thisTotal).lte(left.plus(tolerance));

  return { ok, remaining: Decimal.max(ZERO, left).toFixed(4) };
}
