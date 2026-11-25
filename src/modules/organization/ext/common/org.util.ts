import {
  ForbiddenException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { DataScope } from '../../../../auth/authorization/data-scope';
import { fetchRestaurantToday } from '../../../inventory/batches/batch-status';

export const APP = 'app';

export type Db = Knex | Knex.Transaction;

/* the scope of a route that already demanded the permission restaurant-wide */
export const TENANT_SCOPE: DataScope = {
  all_branches: true,
  branch_ids: [],
  excluded_branch_ids: [],
};

export const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/* 4-decimal money string, half-up (B6) */
export function dec4(value: Decimal.Value): string {
  return new Decimal(value)
    .toDecimalPlaces(4, Decimal.ROUND_HALF_UP)
    .toFixed(4);
}

export function isIsoDay(value: string): boolean {
  if (!ISO_DAY.test(value)) return false;

  const parsed = new Date(`${value}T00:00:00Z`);

  return (
    !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === value
  );
}

export function assertIsoDay(value: string, field: string): void {
  if (!isIsoDay(value)) {
    throw new UnprocessableEntityException({
      code: 'INVALID_DATE',
      message: `${field} must be a real date in the form YYYY-MM-DD.`,
      field,
    });
  }
}

/* a pg `date` comes back as a Date or a string depending on the driver setup */
export function dayOf(value: Date | string | null): string | null {
  if (value === null) return null;

  if (typeof value === 'string') return value.slice(0, 10);

  return value.toISOString().slice(0, 10);
}

export function addDays(day: string, days: number): string {
  const date = new Date(`${day}T00:00:00Z`);

  date.setUTCDate(date.getUTCDate() + days);

  return date.toISOString().slice(0, 10);
}

export function restaurantToday(db: Db): Promise<string> {
  return fetchRestaurantToday(db as Knex);
}

export function requireText(
  value: string | undefined | null,
  code: string,
  message: string,
): string {
  const text = (value ?? '').trim();

  if (text.length === 0) {
    throw new UnprocessableEntityException({ code, message });
  }

  return text;
}

export function branchNotFound(): NotFoundException {
  return new NotFoundException({
    code: 'BRANCH_NOT_FOUND',
    message: 'Branch was not found.',
  });
}

export interface BranchLite {
  id: string;
  code: string;
  name: string;
  parent_branch_id: string | null;
  is_head_office: boolean;
  contract_type: string;
  currency_code: string;
  status: string;
  archived_at: Date | null;
  hierarchy_path: string;
  level_no: number;
}

export async function loadBranch(
  db: Db,
  id: string,
): Promise<BranchLite | undefined> {
  return db('branches')
    .withSchema(APP)
    .select<BranchLite[]>(
      'id',
      'code',
      'name',
      'parent_branch_id',
      'is_head_office',
      'contract_type',
      'currency_code',
      'status',
      'archived_at',
      db.raw('hierarchy_path::text AS hierarchy_path'),
      'level_no',
    )
    .where({ id })
    .first();
}

export async function requireBranch(db: Db, id: string): Promise<BranchLite> {
  const branch = await loadBranch(db, id);

  if (!branch || branch.archived_at) throw branchNotFound();

  return branch;
}

export function requireActiveBranch(branch: BranchLite): BranchLite {
  if (branch.status !== 'active') {
    throw new UnprocessableEntityException({
      code: 'BRANCH_INACTIVE',
      message: `Branch ${branch.code} is not active.`,
      branch_id: branch.id,
    });
  }

  return branch;
}

export function outOfScope(): ForbiddenException {
  return new ForbiddenException({
    code: 'SCOPE_OUT_OF_BOUNDS',
    message: 'This resource is outside your branch scope.',
  });
}

/* the id of a postgres error `code` property, if any */
export function pgCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null;

  const code = (error as { code?: unknown }).code;

  return typeof code === 'string' ? code : null;
}

/* code / message of a Nest exception response (or a plain error) */
export function errorInfo(error: unknown): { code: string; message: string } {
  if (typeof error === 'object' && error !== null) {
    const getResponse = (error as { getResponse?: () => unknown }).getResponse;

    if (typeof getResponse === 'function') {
      const response = getResponse.call(error) as {
        code?: unknown;
        message?: unknown;
      } | null;

      if (response && typeof response === 'object') {
        return {
          code: typeof response.code === 'string' ? response.code : 'ERROR',
          message:
            typeof response.message === 'string'
              ? response.message
              : error instanceof Error
                ? error.message
                : 'Error',
        };
      }
    }

    if (error instanceof Error) {
      return { code: 'ERROR', message: error.message };
    }
  }

  return { code: 'ERROR', message: String(error) };
}
