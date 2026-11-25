import Decimal from 'decimal.js';

import { parseHm } from './time.util';
import type { LocalTime } from './time.util';
import {
  CONDITION_OPERATORS,
  CONDITION_TYPES,
  isConditionGroup,
} from './engine.types';
import type {
  ConditionLeaf,
  ConditionNode,
  ConditionValueObject,
  CustomerInfo,
} from './engine.types';

export const MAX_CONDITION_DEPTH = 3;
export const MAX_CONDITION_NODES = 50;

export interface ConditionEnv {
  cart_subtotal: Decimal;
  item_count: Decimal;
  /* item id -> quantity, category id -> quantity */
  qty_by_item: Map<string, Decimal>;
  qty_by_category: Map<string, Decimal>;
  channel: string;
  branch_id: string;
  order_type: string | null;
  local: LocalTime;
  customer: CustomerInfo | null;
  coupon_codes: string[];
  payment_method: string | null;
}

function asStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((v) => scalarText(v));
  if (value === undefined || value === null) return [];

  return [scalarText(value)];
}

function scalarText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint'
  ) {
    return value.toString();
  }

  return JSON.stringify(value) ?? '';
}

function asObject(value: unknown): ConditionValueObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value
    : {};
}

function compareNumber(
  actual: Decimal,
  operator: string | undefined,
  value: unknown,
): boolean {
  const op = operator ?? 'gte';

  if (op === 'between') {
    const range = asObject(value);

    if (range.min === undefined && range.max === undefined) return false;

    return (
      (range.min === undefined || actual.gte(range.min)) &&
      (range.max === undefined || actual.lte(range.max))
    );
  }

  const expected = new Decimal(
    typeof value === 'string' || typeof value === 'number' ? value : 0,
  );

  switch (op) {
    case 'eq':
      return actual.eq(expected);
    case 'neq':
      return !actual.eq(expected);
    case 'gt':
      return actual.gt(expected);
    case 'gte':
      return actual.gte(expected);
    case 'lt':
      return actual.lt(expected);
    case 'lte':
      return actual.lte(expected);
    default:
      return false;
  }
}

function inList(
  actual: string | null,
  operator: string | undefined,
  value: unknown,
): boolean {
  const list = asStringArray(value);
  const found = actual !== null && list.includes(actual);

  return operator === 'not_in' || operator === 'neq' ? !found : found;
}

function sumQty(map: Map<string, Decimal>, ids: string[] | undefined): Decimal {
  let total = new Decimal(0);

  for (const id of ids ?? []) {
    total = total.plus(map.get(id) ?? 0);
  }

  return total;
}

function evaluateLeaf(leaf: ConditionLeaf, env: ConditionEnv): boolean {
  const value: unknown = leaf.value;

  switch (leaf.type) {
    case 'cart_subtotal':
      return compareNumber(env.cart_subtotal, leaf.operator, value);
    case 'cart_item_count':
      return compareNumber(env.item_count, leaf.operator, value);
    case 'item_in_cart': {
      const v = asObject(value);

      return sumQty(env.qty_by_item, v.item_ids).gte(v.min_qty ?? 1);
    }
    case 'category_in_cart': {
      const v = asObject(value);

      return sumQty(env.qty_by_category, v.category_ids).gte(v.min_qty ?? 1);
    }
    case 'item_quantity': {
      const v = asObject(value);
      const qty = env.qty_by_item.get(v.item_id ?? '') ?? new Decimal(0);

      return compareNumber(qty, leaf.operator ?? 'gte', v.quantity ?? 1);
    }
    case 'channel':
      return inList(env.channel, leaf.operator, value);
    case 'branch':
      return inList(env.branch_id, leaf.operator, value);
    case 'order_type':
      return inList(env.order_type, leaf.operator, value);
    case 'day_of_week': {
      const days = asStringArray(value).map((d) => Number(d));
      const found = days.includes(env.local.dow);

      return leaf.operator === 'not_in' ? !found : found;
    }
    case 'time_range': {
      const v = asObject(value);

      if (!v.from || !v.to) return false;

      const from = parseHm(v.from);
      const to = parseHm(v.to);
      const m = env.local.minutes;

      return from <= to ? m >= from && m < to : m >= from || m < to;
    }
    case 'date_range': {
      const v = asObject(value);

      return (
        (v.from === undefined || env.local.date >= v.from) &&
        (v.to === undefined || env.local.date <= v.to)
      );
    }
    case 'customer_segment': {
      if (!env.customer) return false;

      const list = asStringArray(value);
      const found =
        env.customer.segment_ids.some((s) => list.includes(s)) ||
        (env.customer.health_segment !== null &&
          list.includes(env.customer.health_segment));

      return leaf.operator === 'not_in' ? !found : found;
    }
    case 'customer_first_order':
      if (!env.customer) return false;

      return env.customer.is_first_order === (value !== false);
    case 'payment_method':
      return inList(env.payment_method, leaf.operator, value);
    case 'coupon_code': {
      const list = asStringArray(value).map((c) => c.toUpperCase());
      const found = env.coupon_codes.some((c) => list.includes(c));

      return leaf.operator === 'not_in' ? !found : found;
    }
    case 'loyalty_tier': {
      if (!env.customer) return false;

      const list = asStringArray(value);
      const found =
        (env.customer.vip_tier_id !== null &&
          list.includes(env.customer.vip_tier_id)) ||
        (env.customer.vip_tier_code !== null &&
          list.includes(env.customer.vip_tier_code));

      return leaf.operator === 'not_in' ? !found : found;
    }
    default:
      return false;
  }
}

export interface ConditionResult {
  ok: boolean;
  failed: string[];
}

export function evaluateCondition(
  node: ConditionNode | null,
  env: ConditionEnv,
): ConditionResult {
  if (!node) return { ok: true, failed: [] };

  const failed: string[] = [];
  const run = (n: ConditionNode): boolean => {
    if (!isConditionGroup(n)) {
      const ok = evaluateLeaf(n, env);

      if (!ok) failed.push(n.type);

      return ok;
    }

    if (n.op === 'and') return n.children.every((c) => run(c));

    if (n.op === 'or') {
      const results = n.children.map((c) => run(c));

      return results.some((r) => r);
    }

    /* not: true when none of the children is true */
    const inner = n.children.map((c) => run(c));

    return !inner.some((r) => r);
  };

  const ok = run(node);

  return { ok, failed: ok ? [] : failed };
}

/* ---------------------------- validation ---------------------------- */

export interface ConditionIssue {
  code:
    | 'PRM_CONDITION_LIMIT'
    | 'PRM_CONTRADICTORY_CONDITION'
    | 'PRM_CONDITION_INVALID';
  message: string;
}

function countNodes(node: ConditionNode): number {
  if (!isConditionGroup(node)) return 1;

  return 1 + node.children.reduce((sum, c) => sum + countNodes(c), 0);
}

function depthOf(node: ConditionNode): number {
  if (!isConditionGroup(node)) return 1;

  return 1 + Math.max(0, ...node.children.map((c) => depthOf(c)));
}

export interface Interval {
  min: Decimal | null;
  minStrict: boolean;
  max: Decimal | null;
  maxStrict: boolean;
}

function narrow(interval: Interval, leaf: ConditionLeaf): void {
  const value: unknown = leaf.value;
  const op = leaf.operator ?? 'gte';
  const numeric = (): Decimal =>
    new Decimal(
      typeof value === 'string' || typeof value === 'number' ? value : 0,
    );

  if (op === 'between') {
    const range = asObject(value);

    if (range.min !== undefined) {
      const m = new Decimal(range.min);

      if (!interval.min || m.gt(interval.min)) {
        interval.min = m;
        interval.minStrict = false;
      }
    }

    if (range.max !== undefined) {
      const m = new Decimal(range.max);

      if (!interval.max || m.lt(interval.max)) {
        interval.max = m;
        interval.maxStrict = false;
      }
    }

    return;
  }

  if (op === 'gt' || op === 'gte' || op === 'eq') {
    const m = numeric();

    if (!interval.min || m.gt(interval.min)) {
      interval.min = m;
      interval.minStrict = op === 'gt';
    }
  }

  if (op === 'lt' || op === 'lte' || op === 'eq') {
    const m = numeric();

    if (!interval.max || m.lt(interval.max)) {
      interval.max = m;
      interval.maxStrict = op === 'lt';
    }
  }
}

function emptyInterval(interval: Interval): boolean {
  if (!interval.min || !interval.max) return false;

  if (interval.min.gt(interval.max)) return true;

  return (
    interval.min.eq(interval.max) && (interval.minStrict || interval.maxStrict)
  );
}

/* contradictions are looked for among the numeric leaves of an AND group */
function findContradiction(node: ConditionNode): boolean {
  if (isConditionGroup(node)) {
    if (node.op === 'and') {
      const intervals = new Map<string, Interval>();

      for (const child of node.children) {
        if (
          !isConditionGroup(child) &&
          (child.type === 'cart_subtotal' || child.type === 'cart_item_count')
        ) {
          const interval = intervals.get(child.type) ?? {
            min: null,
            minStrict: false,
            max: null,
            maxStrict: false,
          };

          narrow(interval, child);
          intervals.set(child.type, interval);
        }
      }

      for (const interval of intervals.values()) {
        if (emptyInterval(interval)) return true;
      }
    }

    return node.children.some((c) => findContradiction(c));
  }

  return false;
}

function validateLeaf(leaf: ConditionLeaf): string | null {
  if (!(CONDITION_TYPES as readonly string[]).includes(leaf.type)) {
    return `Unknown condition type ${String(leaf.type)}.`;
  }

  if (
    leaf.operator !== undefined &&
    !(CONDITION_OPERATORS as readonly string[]).includes(leaf.operator)
  ) {
    return `Unknown operator ${String(leaf.operator)}.`;
  }

  if (leaf.value === undefined && leaf.type !== 'customer_first_order') {
    return `Condition ${leaf.type} needs a value.`;
  }

  if (leaf.type === 'cart_subtotal' || leaf.type === 'cart_item_count') {
    const v: unknown = leaf.value;

    if (leaf.operator === 'between') {
      const r = asObject(v);

      if (r.min === undefined && r.max === undefined) {
        return `Condition ${leaf.type} between needs min and/or max.`;
      }
    } else if (
      (typeof v !== 'string' && typeof v !== 'number') ||
      Number.isNaN(Number(v)) ||
      Number(v) < 0
    ) {
      return `Condition ${leaf.type} needs a non-negative number.`;
    }
  }

  return null;
}

function walkLeaves(
  node: ConditionNode,
  visit: (l: ConditionLeaf) => void,
): void {
  if (isConditionGroup(node)) {
    for (const child of node.children) walkLeaves(child, visit);

    return;
  }

  visit(node);
}

export function validateConditionTree(node: ConditionNode): ConditionIssue[] {
  const issues: ConditionIssue[] = [];

  if (countNodes(node) > MAX_CONDITION_NODES) {
    issues.push({
      code: 'PRM_CONDITION_LIMIT',
      message: `A rule can hold at most ${MAX_CONDITION_NODES} condition nodes.`,
    });
  }

  if (depthOf(node) > MAX_CONDITION_DEPTH) {
    issues.push({
      code: 'PRM_CONDITION_LIMIT',
      message: `The condition tree can be at most ${MAX_CONDITION_DEPTH} levels deep.`,
    });
  }

  walkLeaves(node, (leaf) => {
    const problem = validateLeaf(leaf);

    if (problem)
      issues.push({ code: 'PRM_CONDITION_INVALID', message: problem });
  });

  const emptyGroup = (n: ConditionNode): boolean =>
    isConditionGroup(n) &&
    (n.children.length === 0 || n.children.some(emptyGroup));

  if (emptyGroup(node)) {
    issues.push({
      code: 'PRM_CONDITION_INVALID',
      message: 'A condition group cannot be empty.',
    });
  }

  if (issues.length === 0 && findContradiction(node)) {
    issues.push({
      code: 'PRM_CONTRADICTORY_CONDITION',
      message: 'The conditions contradict each other and can never be true.',
    });
  }

  return issues;
}

/* ------------------------------ parsing ----------------------------- */

export type ParsedTree =
  { ok: true; node: ConditionNode | null } | { ok: false; message: string };

function parseNode(input: unknown): ConditionNode | string {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return 'A condition must be an object.';
  }

  const raw = input as Record<string, unknown>;

  if ('op' in raw) {
    const keys = Object.keys(raw).filter((k) => k !== 'op' && k !== 'children');

    if (keys.length > 0)
      return `Unknown field ${keys[0]} in a condition group.`;

    if (raw.op !== 'and' && raw.op !== 'or' && raw.op !== 'not') {
      return 'A group operator must be and, or or not.';
    }

    if (!Array.isArray(raw.children)) return 'A group needs a children array.';

    const children: ConditionNode[] = [];

    for (const child of raw.children as unknown[]) {
      const parsed = parseNode(child);

      if (typeof parsed === 'string') return parsed;

      children.push(parsed);
    }

    return { op: raw.op, children };
  }

  const keys = Object.keys(raw).filter(
    (k) => k !== 'type' && k !== 'operator' && k !== 'value',
  );

  if (keys.length > 0) return `Unknown field ${keys[0]} in a condition.`;

  if (typeof raw.type !== 'string') return 'A condition needs a type.';

  const leaf: ConditionLeaf = {
    type: raw.type as ConditionLeaf['type'],
  };

  if (raw.operator !== undefined) {
    leaf.operator = raw.operator as ConditionLeaf['operator'];
  }

  if (raw.value !== undefined) {
    leaf.value = raw.value as ConditionLeaf['value'];
  }

  return leaf;
}

export function parseConditionTree(input: unknown): ParsedTree {
  if (input === null) return { ok: true, node: null };

  const parsed = parseNode(input);

  return typeof parsed === 'string'
    ? { ok: false, message: parsed }
    : { ok: true, node: parsed };
}
