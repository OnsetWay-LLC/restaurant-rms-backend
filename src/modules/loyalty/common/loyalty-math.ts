import Decimal from 'decimal.js';

/*
 * LOY — pure calculations (no database), unit-tested in loyalty-math.spec.ts.
 * Money has 3 decimals (B6, round half up); ledgers keep 4.
 */

export function pointsToValue(points: number, pointsPerUnit: number): Decimal {
  return new Decimal(points)
    .div(pointsPerUnit)
    .toDecimalPlaces(3, Decimal.ROUND_HALF_UP);
}

/* the most points whose value does not pass the amount */
export function valueToPointsFloor(
  value: Decimal,
  pointsPerUnit: number,
): number {
  if (value.lte(0)) return 0;

  return value.mul(pointsPerUnit).floor().toNumber();
}

export function floorToMultiple(points: number, multiple: number): number {
  if (multiple <= 1) return points;

  return Math.floor(points / multiple) * multiple;
}

/* calendar months, clamped to the last day of a short month */
export function addMonths(date: Date, months: number): Date {
  const result = new Date(date.getTime());
  const day = result.getUTCDate();

  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() + months);

  const lastDay = new Date(
    Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0),
  ).getUTCDate();

  result.setUTCDate(Math.min(day, lastDay));

  return result;
}

export interface EarnLine {
  /* net after discounts, before tax */
  net: Decimal;
  /* points per 1.000 of currency for this line */
  rate: Decimal;
}

/*
 * Points of one invoice: net x rate per line, reduced by the share paid
 * with points, times the tier multiplier, floored once for the invoice.
 */
export function earnPointsForLines(
  lines: EarnLine[],
  paidWithPointsShare: Decimal,
  multiplier: Decimal,
): number {
  const keep = Decimal.max(0, new Decimal(1).minus(paidWithPointsShare));
  const raw = lines.reduce(
    (sum, line) => sum.plus(Decimal.max(0, line.net).mul(line.rate)),
    new Decimal(0),
  );

  return raw.mul(keep).mul(multiplier).floor().toNumber();
}

export interface FifoLot {
  id: string;
  branch_id: string;
  points_remaining: number;
}

export interface FifoOptions {
  /* per_branch scope: only this branch's lots */
  onlyBranchId?: string | null;
  /* unified scope: lots of other branches than this one are capped */
  homeBranchId?: string | null;
  crossBranchLeft?: number | null;
}

export interface FifoResult {
  allocations: { lot_id: string; branch_id: string; points: number }[];
  total: number;
  /* points taken from lots of a branch other than homeBranchId */
  crossBranch: number;
}

/* lots must already be in FIFO order (earliest expiry first) */
export function allocateFifo(
  lots: FifoLot[],
  need: number,
  options: FifoOptions = {},
): FifoResult {
  const allocations: FifoResult['allocations'] = [];
  let left = need;
  let crossLeft =
    options.crossBranchLeft === undefined || options.crossBranchLeft === null
      ? Number.POSITIVE_INFINITY
      : options.crossBranchLeft;
  let crossBranch = 0;

  for (const lot of lots) {
    if (left <= 0) break;
    if (lot.points_remaining <= 0) continue;
    if (options.onlyBranchId && lot.branch_id !== options.onlyBranchId) {
      continue;
    }

    const isCross =
      options.homeBranchId !== undefined &&
      options.homeBranchId !== null &&
      lot.branch_id !== options.homeBranchId;
    let take = Math.min(left, lot.points_remaining);

    if (isCross) {
      take = Math.min(take, crossLeft);
    }

    if (take <= 0) continue;

    allocations.push({
      lot_id: lot.id,
      branch_id: lot.branch_id,
      points: take,
    });
    left -= take;

    if (isCross) {
      crossLeft -= take;
      crossBranch += take;
    }
  }

  return { allocations, total: need - left, crossBranch };
}

/*
 * Splits a money total over keys in proportion to their points; the last
 * key absorbs the rounding so the parts always add up to the total.
 */
export function splitByPoints(
  total: Decimal,
  weights: { key: string; points: number }[],
  decimals = 4,
): { key: string; amount: string }[] {
  const sum = weights.reduce((s, w) => s + w.points, 0);
  const result: { key: string; amount: string }[] = [];
  let given = new Decimal(0);

  weights.forEach((weight, index) => {
    const part =
      index === weights.length - 1
        ? total.minus(given)
        : total
            .mul(weight.points)
            .div(sum)
            .toDecimalPlaces(decimals, Decimal.ROUND_HALF_UP);

    given = given.plus(part);
    result.push({ key: weight.key, amount: part.toFixed(decimals) });
  });

  return result;
}

/* sums consecutive parts of the same key */
export function mergeParts(
  parts: { key: string; amount: string }[],
  decimals = 4,
): { key: string; amount: string }[] {
  const map = new Map<string, Decimal>();

  for (const part of parts) {
    map.set(part.key, (map.get(part.key) ?? new Decimal(0)).plus(part.amount));
  }

  return [...map.entries()].map(([key, amount]) => ({
    key,
    amount: amount.toFixed(decimals),
  }));
}

export interface RedeemLimitInput {
  /* net of the invoice after discounts, before tax */
  eligibleAmount: Decimal;
  maxPct: Decimal;
  /* what is still unpaid on the bill (cannot pay more than it) */
  billRemaining: Decimal | null;
  pointsPerUnit: number;
  multiple: number;
}

/* the most points the bill can take (BR-LOY-02 / 04 / 05) */
export function redeemPointsCeiling(input: RedeemLimitInput): number {
  let cap = input.eligibleAmount.mul(input.maxPct).div(100);

  if (input.billRemaining) cap = Decimal.min(cap, input.billRemaining);

  return floorToMultiple(
    valueToPointsFloor(cap, input.pointsPerUnit),
    input.multiple,
  );
}

/* proportional cancel of the points of an invoice for a cumulative refund */
export function cancelTarget(
  earned: number,
  cumulativeRatio: Decimal,
  alreadyCancelled: number,
): number {
  const ratio = Decimal.min(1, Decimal.max(0, cumulativeRatio));
  const target = ratio.gte('0.9999')
    ? earned
    : new Decimal(earned)
        .mul(ratio)
        .toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
        .toNumber();

  return Math.max(0, target - alreadyCancelled);
}

/* gift card numbers: 15 random digits + a Luhn check digit */
export function luhnCheckDigit(base: string): string {
  let sum = 0;

  for (let i = 0; i < base.length; i += 1) {
    let digit = Number(base[base.length - 1 - i]);

    if (i % 2 === 0) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }

    sum += digit;
  }

  return String((10 - (sum % 10)) % 10);
}

export function isValidLuhn(number: string): boolean {
  if (!/^\d{2,32}$/.test(number)) return false;

  return luhnCheckDigit(number.slice(0, -1)) === number.slice(-1);
}

export function maskCard(number: string): string {
  return `************${number.slice(-4)}`;
}
