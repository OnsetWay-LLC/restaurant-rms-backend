import Decimal from 'decimal.js';

import { computeScore, gradeOf } from './supplier-scoring.service';

describe('supplier scoring', () => {
  it('weights the four rates and re-weights missing ones', () => {
    const full = computeScore({
      on_time: new Decimal(100),
      quality: new Decimal(90),
      price: new Decimal(80),
      returns: new Decimal(100),
    });

    expect(full?.toFixed(2)).toBe('93.00');

    const noReturns = computeScore({
      on_time: new Decimal(50),
      quality: null,
      price: null,
      returns: null,
    });

    expect(noReturns?.toFixed(2)).toBe('50.00');
    expect(
      computeScore({
        on_time: null,
        quality: null,
        price: null,
        returns: null,
      }),
    ).toBeNull();
  });

  it('grades', () => {
    expect(gradeOf(new Decimal(95))).toBe('A');
    expect(gradeOf(new Decimal(75))).toBe('B');
    expect(gradeOf(new Decimal(60))).toBe('C');
    expect(gradeOf(new Decimal(59.99))).toBe('D');
  });
});
