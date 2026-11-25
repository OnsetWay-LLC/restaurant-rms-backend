import Decimal from 'decimal.js';

import { MAPPING_KEYS } from '../accounting.constants';
import { MAX_DECIMALS } from '../n7/n7.common';

import type {
  ComputedLine,
  ConditionScalar,
  ConditionValue,
  PostingRuleLine,
  RuleCondition,
  RuleContext,
} from './posting-rules.types';

export interface RuleShape {
  condition_json: RuleCondition;
  composite_fields: Record<string, string[]>;
  debit_lines: PostingRuleLine[];
  credit_lines: PostingRuleLine[];
}

export class RuleError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

const FIELD_RE = /^[a-z][a-z0-9_]{0,39}$/;
const MAPPING_KEY_SET = new Set<string>(MAPPING_KEYS);

/* stable JSON (sorted keys) to compare two conditions */
export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }

  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(
      ([a], [b]) => a.localeCompare(b),
    );

    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
  }

  return JSON.stringify(value) ?? 'null';
}

function fieldOf(line: PostingRuleLine): string {
  return line.amount_field ?? 'amount';
}

/*
 * BR-ACC-05 - the rule must be balanced symbolically: for every basic amount
 * (atom) the weights on the debit side equal the weights on the credit side.
 * A composite field (e.g. total = sales + tip) counts for each of its parts.
 */
export function validateRule(rule: RuleShape): void {
  if (rule.debit_lines.length === 0 || rule.credit_lines.length === 0) {
    throw new RuleError(
      'POSTING_RULE_NEEDS_BOTH_SIDES',
      'A rule needs at least one debit line and one credit line.',
    );
  }

  for (const [name, parts] of Object.entries(rule.composite_fields)) {
    if (!FIELD_RE.test(name) || parts.length === 0) {
      throw new RuleError(
        'POSTING_RULE_BAD_COMPOSITE',
        `Composite field "${name}" is not valid.`,
      );
    }

    for (const part of parts) {
      if (!FIELD_RE.test(part) || part in rule.composite_fields) {
        throw new RuleError(
          'POSTING_RULE_BAD_COMPOSITE',
          `Composite field "${name}" must be made of basic fields only.`,
        );
      }
    }
  }

  const atoms = (field: string): string[] =>
    rule.composite_fields[field] ?? [field];
  const totals = new Map<string, { debit: Decimal; credit: Decimal }>();

  const add = (side: 'debit' | 'credit', line: PostingRuleLine): void => {
    if (!line.mapping_key === !line.account_id) {
      throw new RuleError(
        'POSTING_RULE_LINE_TARGET',
        'Each line needs exactly one of mapping_key or account_id.',
      );
    }

    if (line.mapping_key && !MAPPING_KEY_SET.has(line.mapping_key)) {
      throw new RuleError(
        'POSTING_RULE_UNKNOWN_MAPPING_KEY',
        `Unknown mapping key "${line.mapping_key}".`,
        {
          mapping_key: line.mapping_key,
        },
      );
    }

    const field = fieldOf(line);

    if (!FIELD_RE.test(field)) {
      throw new RuleError(
        'POSTING_RULE_BAD_FIELD',
        `Amount field "${field}" is not valid.`,
      );
    }

    let weight: Decimal;

    try {
      weight = new Decimal(line.weight_pct);
    } catch {
      throw new RuleError(
        'POSTING_RULE_BAD_WEIGHT',
        'weight_pct is not a number.',
      );
    }

    if (
      !weight.isFinite() ||
      weight.lte(0) ||
      weight.gt(1000) ||
      weight.decimalPlaces() > 4
    ) {
      throw new RuleError(
        'POSTING_RULE_BAD_WEIGHT',
        'weight_pct must be above 0, at most 1000, with at most 4 decimals.',
      );
    }

    for (const atom of atoms(field)) {
      const entry = totals.get(atom) ?? {
        debit: new Decimal(0),
        credit: new Decimal(0),
      };

      entry[side] = entry[side].plus(weight);
      totals.set(atom, entry);
    }
  };

  rule.debit_lines.forEach((line) => add('debit', line));
  rule.credit_lines.forEach((line) => add('credit', line));

  for (const [atom, sum] of totals) {
    if (!sum.debit.eq(sum.credit)) {
      throw new RuleError(
        'POSTING_RULE_UNBALANCED',
        'The rule is not balanced: debit weights must equal credit weights.',
        {
          field: atom,
          debit_weight: sum.debit.toString(),
          credit_weight: sum.credit.toString(),
        },
      );
    }
  }

  validateCondition(rule.condition_json);
}

export function validateCondition(condition: RuleCondition): void {
  for (const [key, value] of Object.entries(condition)) {
    if (!FIELD_RE.test(key)) {
      throw new RuleError(
        'POSTING_RULE_BAD_CONDITION',
        `Condition field "${key}" is not valid.`,
      );
    }

    if (
      value === null ||
      (typeof value === 'object' &&
        !Array.isArray(value) &&
        Object.keys(value).length === 0)
    ) {
      throw new RuleError(
        'POSTING_RULE_BAD_CONDITION',
        `Condition on "${key}" is empty.`,
      );
    }
  }
}

function matchOne(
  expected: ConditionValue,
  actual: ConditionScalar | null | undefined,
): boolean {
  if (Array.isArray(expected)) {
    return actual !== null && actual !== undefined && expected.includes(actual);
  }

  if (typeof expected === 'object') {
    if (
      expected.exists !== undefined &&
      (actual !== null && actual !== undefined) !== expected.exists
    ) {
      return false;
    }

    if (expected.ne !== undefined && actual === expected.ne) return false;

    const numeric = typeof actual === 'number' ? actual : Number.NaN;

    if (expected.gt !== undefined && !(numeric > expected.gt)) return false;
    if (expected.gte !== undefined && !(numeric >= expected.gte)) return false;
    if (expected.lt !== undefined && !(numeric < expected.lt)) return false;
    if (expected.lte !== undefined && !(numeric <= expected.lte)) return false;

    return true;
  }

  return actual === expected;
}

/* every condition field must match (AND); an empty condition matches all */
export function conditionMatches(
  condition: RuleCondition,
  context: RuleContext,
): boolean {
  return Object.entries(condition).every(([key, expected]) =>
    matchOne(expected, context[key]),
  );
}

/*
 * Turns the rule into amounts. `amounts` holds the basic fields; composite
 * fields are summed from their parts. Zero lines are dropped. The rounding
 * difference (at most one unit of the 4th decimal per line) is absorbed by
 * the largest line of the side that is too high.
 */
export function computeLines(
  rule: RuleShape,
  amounts: Record<string, string>,
): ComputedLine[] {
  const valueOf = (field: string): Decimal => {
    const parts = rule.composite_fields[field];

    if (parts) {
      return parts.reduce(
        (sum, part) => sum.plus(valueOf(part)),
        new Decimal(0),
      );
    }

    const raw = amounts[field];

    if (raw === undefined) {
      throw new RuleError(
        'POSTING_RULE_AMOUNT_MISSING',
        `The amount "${field}" was not supplied.`,
        { field },
      );
    }

    let amount: Decimal;

    try {
      amount = new Decimal(raw);
    } catch {
      throw new RuleError(
        'POSTING_RULE_AMOUNT_MISSING',
        `The amount "${field}" is not a number.`,
        { field },
      );
    }

    if (!amount.isFinite() || amount.lt(0)) {
      throw new RuleError(
        'POSTING_RULE_AMOUNT_MISSING',
        `The amount "${field}" must be zero or more.`,
        { field },
      );
    }

    return amount;
  };

  const build = (
    side: 'debit' | 'credit',
    lines: PostingRuleLine[],
  ): ComputedLine[] =>
    lines.map((line) => ({
      side,
      line,
      amount: valueOf(fieldOf(line))
        .mul(line.weight_pct)
        .div(100)
        .toDecimalPlaces(MAX_DECIMALS, Decimal.ROUND_HALF_UP)
        .toFixed(MAX_DECIMALS),
    }));
  const all = [
    ...build('debit', rule.debit_lines),
    ...build('credit', rule.credit_lines),
  ];
  const sum = (side: 'debit' | 'credit'): Decimal =>
    all
      .filter((item) => item.side === side)
      .reduce((total, item) => total.plus(item.amount), new Decimal(0));
  const difference = sum('debit').minus(sum('credit'));

  if (!difference.isZero()) {
    const tolerance = new Decimal('0.0001').mul(all.length);

    if (difference.abs().gt(tolerance)) {
      throw new RuleError(
        'POSTING_RULE_UNBALANCED_AT_RUNTIME',
        'The amounts supplied do not balance with this rule.',
        { difference: difference.toFixed(MAX_DECIMALS) },
      );
    }

    const side: 'debit' | 'credit' = difference.isPositive()
      ? 'debit'
      : 'credit';
    const target = all
      .filter((item) => item.side === side && new Decimal(item.amount).gt(0))
      .sort((a, b) => new Decimal(b.amount).comparedTo(a.amount))[0];

    if (target) {
      target.amount = new Decimal(target.amount)
        .minus(difference.abs())
        .toFixed(MAX_DECIMALS);
    }
  }

  const kept = all.filter((item) => new Decimal(item.amount).gt(0));

  if (kept.length < 2) {
    throw new RuleError(
      'POSTING_RULE_EMPTY',
      'The rule produced fewer than two non-zero lines.',
    );
  }

  return kept;
}
