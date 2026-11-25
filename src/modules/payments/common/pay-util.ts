import { randomBytes } from 'node:crypto';

import Decimal from 'decimal.js';

/* currencies with no decimals / three decimals (ISO 4217 minor units) */
const ZERO_DECIMAL = new Set([
  'BIF',
  'CLP',
  'DJF',
  'GNF',
  'JPY',
  'KMF',
  'KRW',
  'MGA',
  'PYG',
  'RWF',
  'UGX',
  'VND',
  'VUV',
  'XAF',
  'XOF',
  'XPF',
]);
const THREE_DECIMAL = new Set(['BHD', 'JOD', 'KWD', 'OMR', 'TND']);

export function currencyDecimals(currency: string): number {
  const code = currency.toUpperCase();

  if (ZERO_DECIMAL.has(code)) return 0;
  if (THREE_DECIMAL.has(code)) return 3;

  return 2;
}

export class AmountError extends Error {
  constructor(
    readonly code: 'PAY_AMOUNT_PRECISION' | 'PAY_AMOUNT_INVALID',
    message: string,
  ) {
    super(message);
  }
}

/*
 * "12.500" JOD -> "12500". Stripe wants three-decimal currencies in
 * multiples of 10 minor units (the last digit must be 0): anything else is
 * refused instead of being silently rounded.
 */
export function toMinor(amount: string, currency: string): string {
  const value = new Decimal(amount);

  if (!value.isFinite() || value.lte(0)) {
    throw new AmountError(
      'PAY_AMOUNT_INVALID',
      'The amount must be greater than zero.',
    );
  }

  const decimals = currencyDecimals(currency);
  const minor = value.times(new Decimal(10).pow(decimals));

  if (!minor.isInteger()) {
    throw new AmountError(
      'PAY_AMOUNT_PRECISION',
      `${currency.toUpperCase()} allows ${decimals} decimals only.`,
    );
  }

  if (decimals === 3 && !minor.mod(10).isZero()) {
    throw new AmountError(
      'PAY_AMOUNT_PRECISION',
      `${currency.toUpperCase()} card amounts must be in steps of 0.010.`,
    );
  }

  return minor.toFixed(0);
}

/* "12500" JOD -> "12.5000" (4 decimals like every money column) */
export function fromMinor(minor: string | number, currency: string): string {
  const decimals = currencyDecimals(currency);

  return new Decimal(minor).div(new Decimal(10).pow(decimals)).toFixed(4);
}

export function money4(value: Decimal.Value): string {
  return new Decimal(value).toFixed(4);
}

export function randomToken(bytes = 24): string {
  return randomBytes(bytes).toString('base64url');
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function str(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

export function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}...` : text;
}
