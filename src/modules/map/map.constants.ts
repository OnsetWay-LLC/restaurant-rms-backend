import { randomBytes } from 'node:crypto';

export const APP = 'app';

/* injection tokens */
export const MAP_PROVIDERS = Symbol('MAP_PROVIDERS');
export const MAP_OTP_SENDER = Symbol('MAP_OTP_SENDER');

export const TRAVEL_MODES = ['driving', 'bicycling', 'walking'] as const;
export type TravelMode = (typeof TRAVEL_MODES)[number];

export const POD_KINDS = ['photo', 'signature', 'otp'] as const;
export type PodKind = (typeof POD_KINDS)[number];

export const POD_POLICIES = [
  'any',
  'photo',
  'signature',
  'otp',
  'none',
] as const;
export type PodPolicy = (typeof POD_POLICIES)[number];

/* delivery states in which the customer may see the driver on the map */
export const TRACKING_LIVE_STATUSES = [
  'assigned',
  'picked_up',
  'out_for_delivery',
  'on_the_way',
  'arrived',
];

export const TRACKING_TERMINAL_STATUSES = [
  'delivered',
  'cancelled',
  'failed',
  'returned',
];

/* a random URL-safe token (bytes = 24 gives 32 characters) */
export function newToken(bytes = 24): string {
  return randomBytes(bytes).toString('base64url');
}

export function isUnique(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === '23505';
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/* "07xxxxxx89" -> "+9627*****89": never log a full phone number */
export function maskPhone(phone: string): string {
  if (phone.length <= 6) return '***';

  return `${phone.slice(0, 4)}${'*'.repeat(phone.length - 6)}${phone.slice(-2)}`;
}
