import Decimal from 'decimal.js';

import { allocateByWeight, splitStockShare } from './landed-cost.math';

describe('landed cost math', () => {
  it('allocates by weight and the parts add up exactly', () => {
    const parts = allocateByWeight(new Decimal('100'), [
      { id: 'a', weight: new Decimal(1) },
      { id: 'b', weight: new Decimal(1) },
      { id: 'c', weight: new Decimal(1) },
    ]);
    const sum = [...parts.values()].reduce((s, v) => s.plus(v), new Decimal(0));

    expect(sum.toFixed(4)).toBe('100.0000');
    expect(parts.get('a')?.toFixed(4)).toBe('33.3334');
  });

  it('weights by value', () => {
    const parts = allocateByWeight(new Decimal('30'), [
      { id: 'a', weight: new Decimal(200) },
      { id: 'b', weight: new Decimal(100) },
    ]);

    expect(parts.get('a')?.toFixed(4)).toBe('20.0000');
    expect(parts.get('b')?.toFixed(4)).toBe('10.0000');
  });

  it('returns nothing without weight', () => {
    expect(allocateByWeight(new Decimal(10), []).size).toBe(0);
  });

  it('splits between stock and cost of sales', () => {
    const half = splitStockShare(
      new Decimal(10),
      new Decimal(10),
      new Decimal(5),
    );

    expect(half.toInventory.toFixed(4)).toBe('5.0000');
    expect(half.toExpense.toFixed(4)).toBe('5.0000');

    const all = splitStockShare(
      new Decimal(10),
      new Decimal(10),
      new Decimal(50),
    );

    expect(all.toInventory.toFixed(4)).toBe('10.0000');
    expect(all.toExpense.toFixed(4)).toBe('0.0000');

    const none = splitStockShare(
      new Decimal(10),
      new Decimal(10),
      new Decimal(0),
    );

    expect(none.toInventory.toFixed(4)).toBe('0.0000');
    expect(none.toExpense.toFixed(4)).toBe('10.0000');
  });
});
