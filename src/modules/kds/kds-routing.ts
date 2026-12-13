import { UnprocessableEntityException } from '@nestjs/common';
import type { Knex } from 'knex';

import { APP } from './kds.types';

export const ROUTING_MODES = [
  'whole_ticket',
  'by_station',
  'by_station_with_expo',
  'whole_with_highlight',
] as const;

export type RoutingMode = (typeof ROUTING_MODES)[number];
export type PrintSource = 'pos' | 'qr' | 'online' | 'kiosk';

export interface RoutingSettings {
  branch_id: string;
  mode: RoutingMode;
  auto_print_pos: boolean;
  auto_print_qr: boolean;
  auto_print_online: boolean;
  auto_print_kiosk: boolean;
  whole_printer_id: string | null;
  expo_printer_id: string | null;
  meal_label: boolean;
  additions: 'only_new' | 'full_reprint';
  void_ticket: boolean;
  show_source: boolean;
  online_print_on: 'on_accept' | 'on_arrival';
  scheduled_print: 'before_time' | 'on_arrival';
  scheduled_lead_minutes: number;
  fallback_enabled: boolean;
  fallback_printer_id: string | null;
  fallback_alert_kds: boolean;
  updated_at: string | null;
}

export const ROUTING_FIELDS = [
  'mode',
  'auto_print_pos',
  'auto_print_qr',
  'auto_print_online',
  'auto_print_kiosk',
  'whole_printer_id',
  'expo_printer_id',
  'meal_label',
  'additions',
  'void_ticket',
  'show_source',
  'online_print_on',
  'scheduled_print',
  'scheduled_lead_minutes',
  'fallback_enabled',
  'fallback_printer_id',
  'fallback_alert_kds',
] as const;

const BOOLEANS = [
  'auto_print_pos',
  'auto_print_qr',
  'auto_print_online',
  'auto_print_kiosk',
  'meal_label',
  'void_ticket',
  'show_source',
  'fallback_enabled',
  'fallback_alert_kds',
] as const;

const PRINTER_FIELDS = [
  'whole_printer_id',
  'expo_printer_id',
  'fallback_printer_id',
] as const;

export function defaultRouting(branchId: string): RoutingSettings {
  return {
    branch_id: branchId,
    mode: 'whole_ticket',
    auto_print_pos: true,
    auto_print_qr: true,
    auto_print_online: true,
    auto_print_kiosk: true,
    whole_printer_id: null,
    expo_printer_id: null,
    meal_label: true,
    additions: 'only_new',
    void_ticket: true,
    show_source: true,
    online_print_on: 'on_accept',
    scheduled_print: 'before_time',
    scheduled_lead_minutes: 25,
    fallback_enabled: true,
    fallback_printer_id: null,
    fallback_alert_kds: true,
    updated_at: null,
  };
}

/* a branch with no saved row gets the defaults (updated_at null) */
export async function loadRouting(
  db: Knex | Knex.Transaction,
  branchId: string,
): Promise<RoutingSettings> {
  const row = await db('kds_print_routing')
    .withSchema(APP)
    .where({ branch_id: branchId })
    .first<
      (Omit<RoutingSettings, 'updated_at'> & { updated_at: Date }) | undefined
    >();

  if (!row) return defaultRouting(branchId);

  return { ...row, updated_at: new Date(row.updated_at).toISOString() };
}

export function invalidRouting(
  field: string,
  message: string,
): UnprocessableEntityException {
  return new UnprocessableEntityException({
    code: 'KITCHEN_PRINT_ROUTING_INVALID',
    message,
    field,
  });
}

/*
 * The merged settings (current + the fields that were sent) checked as a whole.
 * Returns only the fields that were sent so a PUT keeps the others as they are.
 */
export async function validateRouting(
  db: Knex | Knex.Transaction,
  branchId: string,
  current: RoutingSettings,
  input: Record<string, unknown>,
): Promise<{ merged: RoutingSettings; patch: Record<string, unknown> }> {
  const patch: Record<string, unknown> = {};

  for (const field of ROUTING_FIELDS) {
    if (input[field] !== undefined) patch[field] = input[field];
  }

  if (
    patch.mode !== undefined &&
    !(ROUTING_MODES as readonly string[]).includes(
      typeof patch.mode === 'string' ? patch.mode : '',
    )
  )
    throw invalidRouting('mode', 'Unknown print mode.');

  for (const field of BOOLEANS) {
    if (patch[field] !== undefined && typeof patch[field] !== 'boolean')
      throw invalidRouting(field, `${field} must be true or false.`);
  }

  const oneOf = (field: string, values: string[]) => {
    if (
      patch[field] !== undefined &&
      !values.includes(typeof patch[field] === 'string' ? patch[field] : '')
    )
      throw invalidRouting(field, `${field} is not valid.`);
  };

  oneOf('additions', ['only_new', 'full_reprint']);
  oneOf('online_print_on', ['on_accept', 'on_arrival']);
  oneOf('scheduled_print', ['before_time', 'on_arrival']);

  if (patch.scheduled_lead_minutes !== undefined) {
    const n = patch.scheduled_lead_minutes;

    if (!Number.isInteger(n) || (n as number) < 5 || (n as number) > 120)
      throw invalidRouting(
        'scheduled_lead_minutes',
        'scheduled_lead_minutes must be a whole number from 5 to 120.',
      );
  }

  const merged = {
    ...current,
    ...patch,
    branch_id: branchId,
  };

  for (const field of PRINTER_FIELDS) {
    const id = merged[field];

    if (id === null || id === undefined) continue;

    if (typeof id !== 'string')
      throw invalidRouting(field, `${field} must be a printer id or null.`);

    const printer = await db('kds_printers')
      .withSchema(APP)
      .where({
        id,
        branch_id: branchId,
        purpose: 'kitchen_tickets',
        is_active: true,
      })
      .select<{ id: string }[]>('id')
      .first();

    if (!printer)
      throw invalidRouting(
        field,
        'The printer must be an active kitchen_tickets printer of this branch.',
      );
  }

  if (merged.mode === 'by_station_with_expo' && !merged.expo_printer_id)
    throw invalidRouting(
      'expo_printer_id',
      'The expo mode needs an expo printer.',
    );

  return { merged, patch };
}
