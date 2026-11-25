import Decimal from 'decimal.js';

import {
  addMonths,
  allocateFifo,
  cancelTarget,
  earnPointsForLines,
  isValidLuhn,
  luhnCheckDigit,
  redeemPointsCeiling,
  splitByPoints,
  valueToPointsFloor,
} from './loyalty-math';

describe('loyalty-math', () => {
  it('floors the points of an invoice once', () => {
    const points = earnPointsForLines(
      [
        { net: new Decimal('10.500'), rate: new Decimal(1) },
        { net: new Decimal('4.900'), rate: new Decimal(2) },
      ],
      new Decimal(0),
      new Decimal(1),
    );

    expect(points).toBe(20);
  });

  it('removes the share paid with points and applies the tier multiplier', () => {
    const points = earnPointsForLines(
      [{ net: new Decimal('40'), rate: new Decimal(1) }],
      new Decimal('0.25'),
      new Decimal('1.5'),
    );

    expect(points).toBe(45);
  });

  it('allocates FIFO and caps lots of other branches', () => {
    const lots = [
      { id: 'a', branch_id: 'b2', points_remaining: 300 },
      { id: 'b', branch_id: 'b1', points_remaining: 100 },
      { id: 'c', branch_id: 'b2', points_remaining: 300 },
    ];
    const result = allocateFifo(lots, 600, {
      homeBranchId: 'b1',
      crossBranchLeft: 350,
    });

    expect(result.allocations).toEqual([
      { lot_id: 'a', branch_id: 'b2', points: 300 },
      { lot_id: 'b', branch_id: 'b1', points: 100 },
      { lot_id: 'c', branch_id: 'b2', points: 50 },
    ]);
    expect(result.total).toBe(450);
    expect(result.crossBranch).toBe(350);
  });

  it('keeps the split of a total exact', () => {
    const parts = splitByPoints(new Decimal('1.000'), [
      { key: 'x', points: 1 },
      { key: 'y', points: 1 },
      { key: 'z', points: 1 },
    ]);
    const sum = parts.reduce((s, p) => s.plus(p.amount), new Decimal(0));

    expect(sum.toFixed(4)).toBe('1.0000');
  });

  it('limits a redemption to the percentage of the net', () => {
    const max = redeemPointsCeiling({
      eligibleAmount: new Decimal('10'),
      maxPct: new Decimal('50'),
      billRemaining: null,
      pointsPerUnit: 100,
      multiple: 50,
    });

    expect(max).toBe(500);
    expect(valueToPointsFloor(new Decimal('2.999'), 100)).toBe(299);
  });

  it('cancels points in proportion to the refund', () => {
    expect(cancelTarget(100, new Decimal('0.5'), 0)).toBe(50);
    expect(cancelTarget(100, new Decimal('1'), 50)).toBe(50);
    expect(cancelTarget(100, new Decimal('0.3'), 40)).toBe(0);
  });

  it('adds months clamped to the end of a short month', () => {
    expect(addMonths(new Date('2026-01-31T00:00:00Z'), 1).toISOString()).toBe(
      '2026-02-28T00:00:00.000Z',
    );
    expect(addMonths(new Date('2026-03-15T00:00:00Z'), 12).toISOString()).toBe(
      '2027-03-15T00:00:00.000Z',
    );
  });

  it('validates the Luhn check digit of gift card numbers', () => {
    const base = '601900123456789';
    const number = `${base}${luhnCheckDigit(base)}`;

    expect(isValidLuhn(number)).toBe(true);
    expect(isValidLuhn(`${base}${(Number(number.slice(-1)) + 1) % 10}`)).toBe(
      false,
    );
  });
});
