import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';

import {
  randomToken,
  sha256Hex,
  zonedParts,
  zonedToUtc,
} from '../marketing/common/mkt-util';

import { GEO_TOKEN_PREFIX } from './geo.constants';

const EARTH_RADIUS_M = 6_371_000;

/* great-circle distance in metres */
export function haversineMeters(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
): number {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLon = (lon2 - lon1) * rad;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;

  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(a)));
}

/* a device token: shown once to the client, only its hash is stored */
export function newDeviceToken(): string {
  return `${GEO_TOKEN_PREFIX}${randomToken(24)}`;
}

export function hashToken(token: string): string {
  return sha256Hex(token);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/* parses a JSON object stored as text; null when it is not an object */
export function parseObject(
  raw: string | null,
): Record<string, unknown> | null {
  if (!raw) return null;

  try {
    const value: unknown = JSON.parse(raw);

    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

export function str(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

export function maskPhone(phone: string | null): string | null {
  if (!phone) return null;
  if (phone.length <= 6) return '***';

  return `${phone.slice(0, 4)}****${phone.slice(-2)}`;
}

export function maskEmail(email: string | null): string | null {
  if (!email) return null;

  const at = email.indexOf('@');

  if (at < 1) return '***';

  return `${email.slice(0, 1)}***${email.slice(at)}`;
}

/* ------------------------- signed tickets (stateless) ------------------------- */

const EPHEMERAL_KEY = randomBytes(32);

function ticketKey(): Buffer {
  const raw = process.env.MKT_SECRET_KEY;

  if (raw && raw.length >= 16) {
    return createHash('sha256').update(`geo-ticket:${raw}`).digest();
  }

  /* no secret configured: tickets work until the process restarts */
  return EPHEMERAL_KEY;
}

export interface TicketPayload {
  /* kind: phone | opt | dl */
  k: string;
  /* subject: the phone number or the subscriber id */
  s: string;
  /* offer id, optional */
  o?: string;
  /* branch id, optional */
  b?: string;
  /* extra: wallet platform or similar */
  p?: string;
  exp: number;
}

function isTicketPayload(value: unknown): value is TicketPayload {
  return (
    isRecord(value) &&
    typeof value.k === 'string' &&
    typeof value.s === 'string' &&
    typeof value.exp === 'number'
  );
}

export function signTicket(payload: TicketPayload): string {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString(
    'base64url',
  );
  const mac = createHmac('sha256', ticketKey())
    .update(body)
    .digest('base64url');

  return `${body}.${mac}`;
}

export function verifyTicket(
  token: string,
  kind: string,
): TicketPayload | null {
  const parts = token.split('.');

  if (parts.length !== 2) return null;

  const [body, mac] = parts;
  const expected = createHmac('sha256', ticketKey()).update(body).digest();
  const given = Buffer.from(mac, 'base64url');

  if (given.length !== expected.length || !timingSafeEqual(given, expected))
    return null;

  let parsed: unknown;

  try {
    parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }

  if (!isTicketPayload(parsed)) return null;
  if (parsed.k !== kind || parsed.exp * 1000 < Date.now()) return null;

  return parsed;
}

export function ticketExp(seconds: number): number {
  return Math.floor(Date.now() / 1000) + seconds;
}

/* ------------------------------- time helpers ------------------------------- */

/* 00:00 of today's date in the restaurant time zone, as a UTC instant */
export function startOfLocalDay(now: Date, timeZone: string): Date {
  const p = zonedParts(now, timeZone);

  return zonedToUtc(p.y, p.m, p.d, 0, 0, timeZone);
}

/* weekday (0 = Sunday) and HH:MM of an instant in the restaurant time zone */
export function localClock(
  now: Date,
  timeZone: string,
): { weekday: number; hhmm: string } {
  const p = zonedParts(now, timeZone);
  const weekday = new Date(Date.UTC(p.y, p.m - 1, p.d)).getUTCDay();

  return {
    weekday,
    hhmm: `${String(p.h).padStart(2, '0')}:${String(p.min).padStart(2, '0')}`,
  };
}

/* ------------------------------- text helpers ------------------------------- */

/* vCard 3.0 text escaping */
export function vcardEscape(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/\r?\n/g, '\\n')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,');
}

/* RFC 2425 line folding at 75 octets (continuation lines start with a space) */
export function foldLine(line: string): string {
  const bytes = Buffer.from(line, 'utf8');

  if (bytes.length <= 75) return line;

  const parts: string[] = [];
  let start = 0;
  let limit = 75;

  while (start < bytes.length) {
    let end = Math.min(start + limit, bytes.length);

    /* never cut inside a multi-byte UTF-8 character */
    while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end -= 1;

    parts.push(bytes.subarray(start, end).toString('utf8'));
    start = end;
    limit = 74;
  }

  return parts.join('\r\n ');
}

export function fillUrl(template: string, token: string): string {
  return template.replace('{token}', token);
}

export function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
