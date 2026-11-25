import { createHash, randomBytes } from 'node:crypto';

import Decimal from 'decimal.js';

export const APP = 'app';

/* injection tokens of the pluggable providers */
export const DRC_OTP_PROVIDER = Symbol('DRC_OTP_PROVIDER');
export const DRC_PAYMENT_GATEWAY = Symbol('DRC_PAYMENT_GATEWAY');

export const CUSTOMER_CHANNELS = ['web', 'app'] as const;
export type CustomerChannel = (typeof CUSTOMER_CHANNELS)[number];

export const CUSTOMER_ORDER_TYPES = ['delivery', 'pickup', 'dine_in'] as const;
export type CustomerOrderType = (typeof CUSTOMER_ORDER_TYPES)[number];

/* the POS order type / menu channel of each customer order type */
export const POS_TYPE_OF: Record<CustomerOrderType, string> = {
  delivery: 'delivery',
  pickup: 'takeaway',
  dine_in: 'dine_in',
};

export const MENU_CHANNELS = [
  'dine_in',
  'takeaway',
  'delivery',
  'drive_thru',
  'kiosk',
  'qr_order',
] as const;

export const ACCESS_TTL_MINUTES = 30;
export const GUEST_TTL_HOURS = 12;
export const REFRESH_TTL_DAYS = 30;
export const OTP_TTL_MINUTES = 5;

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/* a random URL-safe token (24 bytes = 32 characters) */
export function newToken(bytes = 24): string {
  return randomBytes(bytes).toString('base64url');
}

export function isUnique(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === '23505';
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function errorCode(error: unknown): string {
  const response = (
    error as { getResponse?: () => unknown } | null
  )?.getResponse?.();

  if (response && typeof response === 'object') {
    const code = (response as { code?: unknown }).code;

    if (typeof code === 'string') return code;
  }

  return 'DRC_ERROR';
}

/* "07xxxxxx89" -> "+9627*****89": never log a full phone number */
export function maskPhone(phone: string): string {
  if (phone.length <= 6) return '***';

  return `${phone.slice(0, 4)}${'*'.repeat(phone.length - 6)}${phone.slice(-2)}`;
}

/* money: rounded to 3 decimals (JOD, half up), written with 4 decimals */
export function money(value: Decimal.Value): string {
  return new Decimal(value)
    .toDecimalPlaces(3, Decimal.ROUND_HALF_UP)
    .toFixed(4);
}

export function qty(value: Decimal.Value): string {
  return new Decimal(value)
    .toDecimalPlaces(3, Decimal.ROUND_HALF_UP)
    .toFixed(3);
}

/* a small in-memory sliding-window limiter (single process, no Redis) */
export class SlidingLimiter {
  private readonly hits = new Map<string, number[]>();

  /* true = allowed */
  allow(key: string, limit: number, windowMs: number): boolean {
    const now = Date.now();
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < windowMs);

    if (recent.length >= limit) {
      this.hits.set(key, recent);

      return false;
    }

    recent.push(now);
    this.hits.set(key, recent);

    return true;
  }

  sweep(maxAgeMs = 10 * 60 * 1000): void {
    const now = Date.now();

    for (const [key, times] of this.hits) {
      const last = times[times.length - 1];

      if (last === undefined || now - last > maxAgeMs) this.hits.delete(key);
    }
  }
}
