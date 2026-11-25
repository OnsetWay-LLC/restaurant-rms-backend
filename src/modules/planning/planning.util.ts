import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { isBranchInScope } from '../../auth/authorization/data-scope';
import type { DataScope } from '../../auth/authorization/data-scope';
import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';

export type Db = Knex | Knex.Transaction;

export const APP = 'app';

/* typed raw query: rows only */
export async function q<T>(
  db: Db,
  sql: string,
  bindings: Knex.RawBinding[] = [],
): Promise<T[]> {
  const result = await db.raw<{ rows: T[] }>(sql, bindings);

  return result.rows;
}

export async function q1<T>(
  db: Db,
  sql: string,
  bindings: Knex.RawBinding[] = [],
): Promise<T | undefined> {
  const rows = await q<T>(db, sql, bindings);

  return rows[0];
}

/* a postgres array literal for `= ANY(?::uuid[])` */
export function pgArray(values: string[]): string {
  return `{${values.join(',')}}`;
}

export function notFound(code: string, message: string): NotFoundException {
  return new NotFoundException({ code, message });
}

export function unprocessable(
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
): UnprocessableEntityException {
  return new UnprocessableEntityException({ code, message, ...extra });
}

export function conflict(
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
): ConflictException {
  return new ConflictException({ code, message, ...extra });
}

export function forbidden(code: string, message: string): ForbiddenException {
  return new ForbiddenException({ code, message });
}

export function assertBranchInScope(
  scope: DataScope,
  branchId: string | null,
): void {
  if (!isBranchInScope(scope, branchId)) {
    throw forbidden('BRANCH_SCOPE_DENIED', 'You cannot access this branch.');
  }
}

/* a permission held anywhere and not denied at tenant level */
export function hasPermission(
  user: AuthenticatedUserContext,
  code: string,
): boolean {
  let allowed = false;

  for (const assignment of user.authorization.assignments) {
    for (const grant of assignment.permissions) {
      if (grant.code !== code) continue;
      if (grant.effect === 'deny' && assignment.scope_type === 'tenant') {
        return false;
      }
      if (grant.effect !== 'deny') allowed = true;
    }
  }

  return allowed;
}

export function stationIdsOf(user: AuthenticatedUserContext): string[] {
  const ids: string[] = [];

  for (const assignment of user.authorization.assignments) {
    if (assignment.scope_type === 'station' && assignment.station_id) {
      ids.push(assignment.station_id);
    }
  }

  return ids;
}

export function d(value: string | number | null | undefined): Decimal {
  return new Decimal(value ?? 0);
}

export function qty(value: Decimal): string {
  return value.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);
}

export function today(): string {
  return new Date().toISOString().slice(0, 10);
}

export function addDays(date: string, days: number): string {
  const base = new Date(`${date}T00:00:00Z`);

  base.setUTCDate(base.getUTCDate() + days);

  return base.toISOString().slice(0, 10);
}

export function daysBetween(from: string, to: string): number {
  const a = new Date(`${from}T00:00:00Z`).getTime();
  const b = new Date(`${to}T00:00:00Z`).getTime();

  return Math.round((b - a) / 86_400_000);
}

export function randomSuffix(): string {
  return Math.random().toString(16).slice(2, 8).toUpperCase();
}

export function documentNo(prefix: string): string {
  return `${prefix}-${today().replace(/-/g, '')}-${randomSuffix()}`;
}

export interface PlanningSettings {
  cfo_cost_delta_threshold_pct: string;
  sensory_pass_score: string;
  monitoring_days: number;
  monitor_threshold_pct: string;
  monitor_critical_days: number;
  strict_maker_checker: boolean;
  capacity_alert_pct: string;
  deviation_note_pct: string;
  readiness_min_pct: string;
  waste_repeat_count: number;
  waste_repeat_days: number;
  escalation_days: number;
  yield_alert_pct: string;
  yield_alert_periods: number;
  prefer_transfer: boolean;
}

export async function loadSettings(db: Db): Promise<PlanningSettings> {
  const row = await q1<PlanningSettings>(
    db,
    `SELECT cfo_cost_delta_threshold_pct::text, sensory_pass_score::text, monitoring_days,
            monitor_threshold_pct::text, monitor_critical_days, strict_maker_checker,
            capacity_alert_pct::text, deviation_note_pct::text, readiness_min_pct::text,
            waste_repeat_count, waste_repeat_days, escalation_days,
            yield_alert_pct::text, yield_alert_periods, prefer_transfer
       FROM ${APP}.ppl_settings WHERE id = 1`,
  );

  if (!row) {
    throw notFound('PPL_SETTINGS_MISSING', 'Planning settings row is missing.');
  }

  return row;
}

export async function raiseAlert(
  db: Db,
  input: {
    alert_type: string;
    severity: 'info' | 'warning' | 'critical';
    branch_id: string | null;
    recipe_id: string | null;
    ref_id: string | null;
    message: string;
    payload?: Record<string, unknown>;
    dedupe_key: string;
  },
): Promise<void> {
  await db.raw(
    `INSERT INTO ${APP}.ppl_alerts
       (alert_type, severity, branch_id, recipe_id, ref_id, message, payload, dedupe_key)
     VALUES (?, ?, ?, ?, ?, ?, ?::jsonb, ?)
     ON CONFLICT (dedupe_key) DO NOTHING`,
    [
      input.alert_type,
      input.severity,
      input.branch_id,
      input.recipe_id,
      input.ref_id,
      input.message,
      JSON.stringify(input.payload ?? {}),
      input.dedupe_key,
    ],
  );
}
