import { Injectable, UnprocessableEntityException } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';
import { Subject } from 'rxjs';

import type { DataScope } from '../../../auth/authorization/data-scope';
import { many, S } from '../delivery.db';
import type { Db } from '../delivery.db';

export const d = (value: Decimal.Value | null | undefined): Decimal =>
  new Decimal(value ?? 0);

export function m4(value: Decimal.Value): string {
  return new Decimal(value)
    .toDecimalPlaces(4, Decimal.ROUND_HALF_UP)
    .toFixed(4);
}

export function fail(
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
): never {
  throw new UnprocessableEntityException({ code, message, ...extra });
}

/* ------------------------------ settings ----------------------------- */

export interface OpsSettings {
  grace_minutes: number;
  safety_margin_minutes: number;
  default_prep_minutes: number;
  default_eta_minutes: number;
  max_attempts: number;
  cash_tolerance: string;
  rounding_tolerance: string;
  dispute_approval_threshold: string;
  batch_radius_m: number;
  batch_window_minutes: number;
  allow_early_dispatch: boolean;
  dispatch_mode: 'manual' | 'assisted';
  platform_accept_timeout_seconds: number;
  weekend_days: number[];
  updated_at: Date | null;
}

export async function loadSettings(db: Db): Promise<OpsSettings> {
  const rows = await many<OpsSettings>(
    db.from(`${S}.dlv_ops_settings`).select('*').where({ id: 1 }),
  );

  return rows[0];
}

/* ------------------------------ time ----------------------------- */

export function addMinutes(date: Date, minutes: number): Date {
  return new Date(date.getTime() + minutes * 60000);
}

export function minutesBetween(from: Date, to: Date): number {
  return Math.round((to.getTime() - from.getTime()) / 60000);
}

/* ------------------------------ events ----------------------------- */

export interface DlvStatusEvent {
  kind: 'delivery.status.changed' | 'platform.order.changed';
  order_id: string;
  branch_id: string;
  status: string;
  driver_id: string | null;
  at: string;
}

/*
 * In-process bus. The tracking / SSE module (D2_MAP) and the KDS can
 * subscribe to `events$`; nothing here depends on them.
 */
@Injectable()
export class DlvEventsService {
  private readonly subject = new Subject<DlvStatusEvent>();

  readonly events$ = this.subject.asObservable();

  emit(event: DlvStatusEvent): void {
    this.subject.next(event);
  }
}

/* ------------------------------ ports ----------------------------- */

/*
 * What the platform must hear back (accept, reject, cancel). No network
 * call is made here: the default implementation only logs.
 */
export interface PlatformOutboundPort {
  accepted(providerCode: string, externalOrderId: string, prep: number): void;
  rejected(providerCode: string, externalOrderId: string, reason: string): void;
  cancelled(
    providerCode: string,
    externalOrderId: string,
    reason: string,
  ): void;
  /* N5_DLV_PLAT: optional so older implementations keep compiling */
  ready?(providerCode: string, externalOrderId: string): void;
  dispatched?(providerCode: string, externalOrderId: string): void;
}

export const PLATFORM_OUTBOUND = Symbol('DLV_PLATFORM_OUTBOUND');

export interface TaxInvoiceRequest {
  id: string;
  platform_order_id: string;
  branch_id: string;
  role: string;
  recipient: 'consumer' | 'platform';
  basis: 'gross' | 'net';
  amount: string;
  tax_amount: string;
}

/*
 * FR-DLV-027 hook to the national e-invoicing engine. Default: leaves the
 * request `pending` (a clerk or the EIN wiring records the outcome).
 */
export interface TaxInvoicePort {
  submit(request: TaxInvoiceRequest): Promise<{
    status: 'pending' | 'submitted' | 'accepted' | 'rejected';
    document_ref: string | null;
  }>;
}

export const TAX_INVOICE_PORT = Symbol('DLV_TAX_INVOICE_PORT');

export type Trx = Knex.Transaction;

/* restaurant business date (timezone of the restaurant profile) */
export async function businessToday(db: Db): Promise<string> {
  const result = await db.raw<{ rows: { today: string }[] }>(`
    SELECT COALESCE(
      (SELECT (now() AT TIME ZONE timezone)::date FROM ${S}.restaurant_profile LIMIT 1),
      CURRENT_DATE
    )::text AS today
  `);

  return result.rows[0].today;
}

/* normalises a phone number; null when it cannot be one */
export function cleanPhone(value: string): string | null {
  const cleaned = value.replace(/[\s\-()]/g, '');

  return /^\+?[0-9]{7,15}$/.test(cleaned) ? cleaned : null;
}

/* limits a query to the branches the user may see */
export function applyScope(
  query: Knex.QueryBuilder,
  scope: DataScope,
  column: string,
): void {
  if (scope.all_branches) {
    if (scope.excluded_branch_ids.length > 0) {
      void query.whereNotIn(column, scope.excluded_branch_ids);
    }

    return;
  }

  void query.whereIn(column, scope.branch_ids);
}

export interface Page<T> {
  items: T[];
  total: number;
  page: number;
  limit: number;
}

export function pageOf(
  page: number | undefined,
  limit: number | undefined,
): { page: number; limit: number; offset: number } {
  const p = page ?? 1;
  const l = limit ?? 50;

  return { page: p, limit: l, offset: (p - 1) * l };
}
