import Decimal from 'decimal.js';

import { splitSpecialLine } from './special-tax';
import type { SpecialRule } from './special-tax';

const specific: SpecialRule = {
  group_code: 'SOFT',
  calc_method: 'specific',
  rate: '11',
};
const percent: SpecialRule = {
  group_code: 'LUX',
  calc_method: 'ad_valorem',
  rate: '10',
};
const r16 = new Decimal('0.16');

function split(
  rule: SpecialRule,
  qty: string,
  gross: string,
  opts: { rate?: Decimal; taxable?: boolean; inclusive?: boolean } = {},
) {
  const out = splitSpecialLine({
    rule,
    quantity: new Decimal(qty),
    gross: new Decimal(gross),
    salesRate: opts.rate ?? r16,
    taxable: opts.taxable ?? true,
    inclusive: opts.inclusive ?? false,
  });

  return {
    net: out.net.toFixed(4),
    special: out.special.toFixed(4),
    tax: out.itemTax.toFixed(4),
  };
}

describe('X5 special tax of a sale line', () => {
  it('owner receipt: 2 x 15 with 11 per unit', () => {
    expect(split(specific, '2', '30')).toEqual({
      net: '30.0000',
      special: '22.0000',
      tax: '8.3200',
    });
  });

  it('owner receipt totals: 60 + 44 = 104 taxable, 16.640 tax, 120.640 total', () => {
    const a = split(specific, '2', '30');
    const b = split(specific, '2', '30');
    const net = new Decimal(a.net).plus(b.net);
    const special = new Decimal(a.special).plus(b.special);
    const tax = new Decimal(a.tax).plus(b.tax);

    expect(net.toFixed(3)).toBe('60.000');
    expect(special.toFixed(3)).toBe('44.000');
    expect(net.plus(special).toFixed(3)).toBe('104.000');
    expect(tax.toFixed(3)).toBe('16.640');
    expect(net.plus(special).plus(tax).toFixed(3)).toBe('120.640');
  });

  it('a discount lowers the net, not the fixed special tax', () => {
    expect(split(specific, '2', '25')).toEqual({
      net: '25.0000',
      special: '22.0000',
      tax: '7.5200',
    });
  });

  it('percentage special tax is a share of the net after the discount', () => {
    expect(split(percent, '1', '100')).toEqual({
      net: '100.0000',
      special: '10.0000',
      tax: '17.6000',
    });
  });

  it('an exempt group pays no sales tax but still the special tax', () => {
    expect(split(specific, '2', '30', { taxable: false })).toEqual({
      net: '30.0000',
      special: '22.0000',
      tax: '0.0000',
    });
  });

  it('tax-inclusive price: the shelf price holds the special tax and the sales tax', () => {
    /* 58.000 for 2 units: (net 28 + special 22) x 1.16 = 58 */
    expect(split(specific, '2', '58', { inclusive: true })).toEqual({
      net: '28.0000',
      special: '22.0000',
      tax: '8.0000',
    });
  });

  it('tax-inclusive percentage special tax', () => {
    /* net 100, special 10, tax 17.6 -> 127.6 */
    expect(split(percent, '1', '127.6', { inclusive: true })).toEqual({
      net: '100.0000',
      special: '10.0000',
      tax: '17.6000',
    });
  });

  it('an inclusive price below the special tax gives a negative net (the engine answers 422)', () => {
    expect(
      new Decimal(
        split(specific, '2', '10', { inclusive: true }).net,
      ).isNegative(),
    ).toBe(true);
  });
});
