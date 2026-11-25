import { realizedFxDifference, toBookCurrency } from './invoice-fx';

describe('invoice fx', () => {
  it('converts to the book currency with 4 decimals', () => {
    expect(toBookCurrency('100', '0.709').toFixed(4)).toBe('70.9000');
    expect(toBookCurrency('33.3333', '0.709').toFixed(4)).toBe('23.6333');
  });

  it('gives a gain when the currency got cheaper before payment', () => {
    const r = realizedFxDifference('70.9000', '0.709', '0.700');

    expect(r.cash_paid.toFixed(4)).toBe('70.0000');
    expect(r.difference.toFixed(4)).toBe('0.9000');
  });

  it('gives a loss when it got dearer', () => {
    const r = realizedFxDifference('70.9000', '0.709', '0.720');

    expect(r.difference.toFixed(4)).toBe('-1.1000');
  });
});
