import { findLadderConflict } from './vip-ladder';

const tier = (
  code: string,
  priority: number,
  spend: number,
  visits: number,
) => ({
  tier_code: code,
  priority,
  min_spend_threshold: spend,
  min_visit_count: visits,
});

describe('findLadderConflict', () => {
  it('accepts an ascending ladder', () => {
    expect(
      findLadderConflict([
        tier('SILVER', 1, 500, 5),
        tier('GOLD', 2, 1500, 5),
        tier('PLATINUM', 3, 3000, 20),
      ]),
    ).toBeNull();
  });

  it('rejects a higher tier that is easier in spend', () => {
    expect(
      findLadderConflict([tier('SILVER', 1, 500, 5), tier('GOLD', 2, 400, 10)]),
    ).toEqual({ lower: 'SILVER', higher: 'GOLD' });
  });

  it('rejects identical thresholds', () => {
    expect(
      findLadderConflict([tier('A', 1, 500, 5), tier('B', 2, 500, 5)]),
    ).not.toBeNull();
  });

  it('does not care about the order it receives the tiers in', () => {
    expect(
      findLadderConflict([tier('GOLD', 2, 1500, 5), tier('SILVER', 1, 500, 5)]),
    ).toBeNull();
  });
});
