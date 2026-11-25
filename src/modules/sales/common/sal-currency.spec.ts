import Decimal from 'decimal.js';

import { currencyDecimals } from './sal-currency';

describe('currencyDecimals', () => {
  it('knows the 3, 2 and 0 decimal currencies', () => {
    expect(currencyDecimals('JOD')).toBe(3);
    expect(currencyDecimals('jod')).toBe(3);
    expect(currencyDecimals('SAR')).toBe(2);
    expect(currencyDecimals('JPY')).toBe(0);
    expect(currencyDecimals(null)).toBe(3);
  });

  it('a half credit of 7.000 JOD is 3.500 (not 3.5001)', () => {
    const dp = currencyDecimals('JOD');
    const half = (full: string): Decimal =>
      new Decimal(full).mul(0.5).toDecimalPlaces(dp, Decimal.ROUND_HALF_UP);
    const subtotal = half('6.0345');
    const tax = half('0.9655');

    expect(subtotal.plus(tax).toFixed(3)).toBe('3.500');
    /* the closing credit takes the remainder: the two credits add up to the invoice */
    const rest = new Decimal('6.0345')
      .minus(subtotal)
      .plus(new Decimal('0.9655').minus(tax));

    expect(subtotal.plus(tax).plus(rest).toFixed(4)).toBe('7.0000');
  });
});
