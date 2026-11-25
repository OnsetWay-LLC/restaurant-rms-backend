import {
  ForbiddenException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { DataScope } from '../../../auth/authorization/data-scope';

export const APP = 'app';

export type Db = Knex | Knex.Transaction;

export type Severity = 'info' | 'warning' | 'critical';

export const SEVERITY_RANK: Record<Severity, number> = {
  critical: 3,
  warning: 2,
  info: 1,
};

/* 4-decimal money / quantity string, half-up (B6) */
export function dec4(value: Decimal.Value): string {
  return new Decimal(value)
    .toDecimalPlaces(4, Decimal.ROUND_HALF_UP)
    .toFixed(4);
}

export function dec2(value: Decimal.Value): string {
  return new Decimal(value)
    .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
    .toFixed(2);
}

/* a valid IANA zone, else UTC */
export function safeTimezone(tz: string | null | undefined): string {
  if (!tz) return 'UTC';

  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date());

    return tz;
  } catch {
    return 'UTC';
  }
}

/* BR-QLT-05 - the operating day of an instant in the branch timezone */
export function localDate(at: Date, tz: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: safeTimezone(tz),
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(at);
}

export function addDays(day: string, days: number): string {
  const d = new Date(`${day}T00:00:00Z`);

  d.setUTCDate(d.getUTCDate() + days);

  return d.toISOString().slice(0, 10);
}

export function monthStart(day: string): string {
  return `${day.slice(0, 7)}-01`;
}

export function monthEnd(day: string): string {
  const d = new Date(`${monthStart(day)}T00:00:00Z`);

  d.setUTCMonth(d.getUTCMonth() + 1);
  d.setUTCDate(0);

  return d.toISOString().slice(0, 10);
}

export interface BranchTzRow {
  id: string;
  timezone_code: string;
  status: string;
}

export async function loadBranch(
  db: Db,
  branchId: string,
): Promise<BranchTzRow> {
  const branch = await db('branches')
    .withSchema(APP)
    .where({ id: branchId })
    .select<BranchTzRow[]>('id', 'timezone_code', 'status')
    .first();

  if (!branch) {
    throw new NotFoundException({
      code: 'BRANCH_NOT_FOUND',
      message: 'Branch was not found.',
    });
  }

  return branch;
}

export function validationError(message: string): UnprocessableEntityException {
  return new UnprocessableEntityException({
    code: 'VALIDATION_ERROR',
    message,
  });
}

export function notFound(code: string, message: string): NotFoundException {
  return new NotFoundException({ code, message });
}

/* BR-QLT-07 style: a branch must be inside the caller's scope */
export function branchAllowed(scope: DataScope, branchId: string): boolean {
  if (scope.all_branches) {
    return !scope.excluded_branch_ids.includes(branchId);
  }

  return scope.branch_ids.includes(branchId);
}

export function assertBranchAllowed(scope: DataScope, branchId: string): void {
  if (!branchAllowed(scope, branchId)) {
    throw new ForbiddenException({
      code: 'FORBIDDEN',
      message: 'This branch is outside your scope.',
    });
  }
}

/* restricts a query on a nullable branch column to the caller's scope */
export function scopeBranches(
  query: Knex.QueryBuilder,
  column: string,
  scope: DataScope,
): void {
  if (scope.all_branches) {
    if (scope.excluded_branch_ids.length > 0) {
      const excluded = scope.excluded_branch_ids;

      query.where((b) => {
        void b.whereNull(column).orWhereNotIn(column, excluded);
      });
    }

    return;
  }

  query.whereIn(column, scope.branch_ids);
}

export interface Page {
  limit: number;
  offset: number;
}

export function pageOf(limit?: number, offset?: number): Page {
  return {
    limit: Math.min(Math.max(limit ?? 50, 1), 200),
    offset: Math.max(offset ?? 0, 0),
  };
}

export function isUniqueViolation(
  error: unknown,
  constraint?: string,
): boolean {
  const e = error as { code?: unknown; constraint?: unknown };

  if (e.code !== '23505') return false;

  return constraint === undefined || e.constraint === constraint;
}

/* typed raw query (rows only) */
export async function rawRows<T>(
  db: Db,
  sql: string,
  bindings: readonly unknown[] = [],
): Promise<T[]> {
  const result = await db.raw<{ rows: T[] }>(
    sql,
    bindings as Knex.RawBinding[],
  );

  return result.rows;
}

/* SQL fragment limiting `column` to the caller's branches */
export function scopeSql(
  scope: DataScope,
  column: string,
): { sql: string; bindings: unknown[] } {
  if (scope.all_branches) {
    return scope.excluded_branch_ids.length > 0
      ? {
          sql: ` AND ${column} <> ALL(?::uuid[])`,
          bindings: [scope.excluded_branch_ids],
        }
      : { sql: '', bindings: [] };
  }

  return {
    sql: ` AND ${column} = ANY(?::uuid[])`,
    bindings: [scope.branch_ids],
  };
}
