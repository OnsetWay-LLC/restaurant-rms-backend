import { randomBytes } from 'node:crypto';

export const APP = 'app';

export const REQUEST_TYPES = [
  'call_waiter',
  'order_more',
  'bill',
  'need_service',
  'help_complaint',
] as const;

export type RequestType = (typeof REQUEST_TYPES)[number];

export const SERVICE_SUBTYPES = ['water', 'napkins', 'other'] as const;

export const ACTIVE_REQUEST_STATUSES = ['pending', 'acknowledged'];

export const ORDER_MODES = ['assisted', 'direct'] as const;

/* Q1 kiosk */
export const KIOSK_PAYMENT_METHODS = ['card', 'counter'] as const;
export const KIOSK_CARD_MOCK_MODES = ['auto', 'manual'] as const;

export const KIOSK_CARD_PROVIDERS = ['disabled', 'mock', 'connector'] as const;

/* the menu channel the guest phone sees */
export const QR_CHANNEL = 'qr_order' as const;

/* injection tokens of the pluggable providers */
export const QR_WEB_PUSH_PROVIDER = Symbol('QR_WEB_PUSH_PROVIDER');
export const QR_NOTIFICATION_PROVIDER = Symbol('QR_NOTIFICATION_PROVIDER');

export const SESSION_EXPIRED = {
  code: 'QR_SESSION_EXPIRED',
  message: 'This table session has ended. Scan the QR code on the table again.',
};

/* a random URL-safe token (24 bytes = 32 characters) */
export function newToken(bytes = 24): string {
  return randomBytes(bytes).toString('base64url');
}

export function isUnique(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === '23505';
}

/* the code of a Nest HttpException body, when it has one */
export function errorCode(error: unknown): string {
  const response = (
    error as { getResponse?: () => unknown } | null
  )?.getResponse?.();

  if (response && typeof response === 'object') {
    const code = (response as { code?: unknown }).code;

    if (typeof code === 'string') return code;
  }

  return 'QR_ERROR';
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/* "07xxxxxx89" -> "+9627*****89": never log a full phone number */
export function maskPhone(phone: string): string {
  if (phone.length <= 6) return '***';

  return `${phone.slice(0, 4)}${'*'.repeat(phone.length - 6)}${phone.slice(-2)}`;
}
