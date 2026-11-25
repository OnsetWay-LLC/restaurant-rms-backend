import { randomUUID } from 'node:crypto';

import { BadRequestException } from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { hasCrmPermission } from '../../crm/common/crm-perms';

const APP = 'app';

export function newId(): string {
  return randomUUID();
}

/* the money operations need a client-generated key (8–100 chars) */
export function requireKey(key: string | undefined): string {
  if (!key || key.length < 8 || key.length > 100) {
    throw new BadRequestException({
      code: 'IDEMPOTENCY_KEY_INVALID',
      message: 'The Idempotency-Key header (8 to 100 characters) is required.',
    });
  }

  return key;
}

export function can(user: AuthenticatedUserContext, code: string): boolean {
  return hasCrmPermission(user, code);
}

/* the full balance is for the till, not for the waiter (decision LOY) */
export function canSeeBalance(user: AuthenticatedUserContext): boolean {
  return (
    can(user, 'loy.redeem') ||
    can(user, 'loy.adjust') ||
    can(user, 'loy.reports') ||
    can(user, 'loy.settings')
  );
}

/* today's date in the database clock, as YYYY-MM-DD */
export async function dbToday(db: Knex | Knex.Transaction): Promise<string> {
  const result = await db.raw<{ rows: { d: string }[] }>(
    'SELECT now()::date::text AS d',
  );

  return result.rows[0].d;
}

export async function dbNow(db: Knex | Knex.Transaction): Promise<Date> {
  const result = await db.raw<{ rows: { t: Date }[] }>('SELECT now() AS t');

  return result.rows[0].t;
}

export interface LoyAuditEvent {
  entityType: string;
  entityId?: string | null;
  eventType: string;
  before?: unknown;
  after?: unknown;
  actorUserId: string | null;
}

export async function writeAudit(
  db: Knex | Knex.Transaction,
  event: LoyAuditEvent,
): Promise<void> {
  await db('loy_audit')
    .withSchema(APP)
    .insert({
      entity_type: event.entityType,
      entity_id: event.entityId ?? null,
      event_type: event.eventType,
      before_value:
        event.before === undefined ? null : JSON.stringify(event.before),
      after_value:
        event.after === undefined ? null : JSON.stringify(event.after),
      actor_user_id: event.actorUserId,
    });
}

export async function writeEvent(
  db: Knex | Knex.Transaction,
  event: {
    type: string;
    severity?: 'info' | 'warning' | 'critical';
    customerId?: string | null;
    branchId?: string | null;
    payload?: unknown;
  },
): Promise<void> {
  await db('loy_events')
    .withSchema(APP)
    .insert({
      event_type: event.type,
      severity: event.severity ?? 'info',
      customer_id: event.customerId ?? null,
      branch_id: event.branchId ?? null,
      payload:
        event.payload === undefined ? null : JSON.stringify(event.payload),
    });
}

/* CSV with a UTF-8 BOM so Excel reads Arabic names */
export function toCsv(
  columns: string[],
  rows: Record<string, unknown>[],
): string {
  const cell = (value: unknown): string => {
    if (value === null || value === undefined) return '';

    let text: string;

    if (value instanceof Date) text = value.toISOString();
    else if (typeof value === 'string') text = value;
    else if (
      typeof value === 'number' ||
      typeof value === 'boolean' ||
      typeof value === 'bigint'
    ) {
      text = value.toString();
    } else text = JSON.stringify(value);

    return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  const lines = [columns.join(',')];

  for (const row of rows) {
    lines.push(columns.map((column) => cell(row[column])).join(','));
  }

  return `\uFEFF${lines.join('\r\n')}\r\n`;
}
