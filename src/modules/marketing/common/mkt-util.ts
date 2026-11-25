import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from 'crypto';

import Decimal from 'decimal.js';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { TEMPLATE_VARIABLES } from '../marketing.constants';

/* ------------------------------- tokens ------------------------------- */

export function randomToken(bytes = 24): string {
  return randomBytes(bytes).toString('base64url');
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/*
 * Deterministic 0-99 bucket for a customer in a campaign (BR-MKT-09): the
 * same customer always lands in the same bucket, also after a restart.
 */
export function bucketOf(campaignId: string, customerId: string): number {
  const digest = createHash('sha256')
    .update(`${campaignId}:${customerId}`)
    .digest();

  return digest.readUInt32BE(0) % 100;
}

/* --------------------------- secret encryption --------------------------- */

function secretKey(): Buffer | null {
  const raw = process.env.MKT_SECRET_KEY;

  if (!raw || raw.length < 16) return null;

  return createHash('sha256').update(raw).digest();
}

export function canEncryptSecrets(): boolean {
  return secretKey() !== null;
}

export function encryptSecret(plain: string): string {
  const key = secretKey();

  if (!key) throw new Error('MKT_SECRET_KEY is not configured');

  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();

  return [iv, tag, enc].map((b) => b.toString('base64')).join('.');
}

export function decryptSecret(blob: string): string {
  const key = secretKey();

  if (!key) throw new Error('MKT_SECRET_KEY is not configured');

  const [iv, tag, enc] = blob.split('.').map((p) => Buffer.from(p, 'base64'));
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);

  return Buffer.concat([decipher.update(enc), decipher.final()]).toString(
    'utf8',
  );
}

/* ------------------------------ templates ------------------------------ */

const VAR_PATTERN = /\{\{\s*([a-z_]+)\s*\}\}/g;

export function extractVariables(text: string): string[] {
  const found = new Set<string>();

  for (const match of text.matchAll(VAR_PATTERN)) {
    found.add(match[1]);
  }

  return [...found];
}

export function unknownVariables(text: string): string[] {
  const allowed: readonly string[] = TEMPLATE_VARIABLES;

  return extractVariables(text).filter((v) => !allowed.includes(v));
}

export function renderTemplate(
  text: string,
  vars: Record<string, string>,
): string {
  return text.replace(VAR_PATTERN, (_all, name: string) => vars[name] ?? '');
}

/* ----------------------------- SMS segments ----------------------------- */

const GSM_BASIC =
  '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞ\u001BÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà';
const GSM_EXT = '^{}\\[~]|€\f';

export function isGsm7(text: string): boolean {
  for (const ch of text) {
    if (!GSM_BASIC.includes(ch) && !GSM_EXT.includes(ch)) return false;
  }

  return true;
}

/*
 * GSM-7: 160 chars (153 per part when split). UCS-2 (Arabic): 70 (67 per
 * part). Extension characters take two GSM-7 positions.
 */
export function smsSegments(text: string): {
  encoding: 'gsm7' | 'ucs2';
  length: number;
  segments: number;
} {
  if (isGsm7(text)) {
    let length = 0;

    for (const ch of text) length += GSM_EXT.includes(ch) ? 2 : 1;

    return {
      encoding: 'gsm7',
      length,
      segments: length <= 160 ? 1 : Math.ceil(length / 153),
    };
  }

  const length = text.length;

  return {
    encoding: 'ucs2',
    length,
    segments: length <= 70 ? 1 : Math.ceil(length / 67),
  };
}

/* ------------------------------ validation ------------------------------ */

export function isE164(phone: string | null): boolean {
  return phone !== null && /^\+[1-9]\d{7,14}$/.test(phone);
}

export function isEmail(email: string | null): boolean {
  return email !== null && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

/* --------------------------- time zone helpers --------------------------- */

export interface ZonedParts {
  y: number;
  m: number;
  d: number;
  h: number;
  min: number;
  s: number;
}

export function zonedParts(date: Date, timeZone: string): ZonedParts {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const out: Record<string, number> = {};

  for (const p of fmt.formatToParts(date)) {
    if (p.type !== 'literal') out[p.type] = Number(p.value);
  }

  return {
    y: out.year,
    m: out.month,
    d: out.day,
    h: out.hour,
    min: out.minute,
    s: out.second,
  };
}

/* offset of the zone from UTC (minutes) at an instant */
function offsetMinutes(date: Date, timeZone: string): number {
  const p = zonedParts(date, timeZone);
  const asUtc = Date.UTC(p.y, p.m - 1, p.d, p.h, p.min, p.s);

  return Math.round((asUtc - Math.floor(date.getTime() / 1000) * 1000) / 60000);
}

/* the UTC instant at which the wall clock in the zone shows y-m-d h:min */
export function zonedToUtc(
  y: number,
  m: number,
  d: number,
  h: number,
  min: number,
  timeZone: string,
): Date {
  const guess = Date.UTC(y, m - 1, d, h, min);
  let result = guess - offsetMinutes(new Date(guess), timeZone) * 60000;
  /* a second pass settles the offset when a DST change lies in between */
  result = guess - offsetMinutes(new Date(result), timeZone) * 60000;

  return new Date(result);
}

export function toMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);

  return h * 60 + m;
}

export function dateKey(y: number, m: number, d: number): string {
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/*
 * Quiet hours (FR-MKT-011): returns null when "now" is inside the allowed
 * window on an allowed day, otherwise the instant the next window opens.
 * The offset is taken at that instant, so daylight saving is right.
 */
export function nextWindowOpen(
  now: Date,
  timeZone: string,
  windowStart: string,
  windowEnd: string,
  blockedDates: string[],
): Date | null {
  const p = zonedParts(now, timeZone);
  const minutes = p.h * 60 + p.min;
  const start = toMinutes(windowStart);
  const end = toMinutes(windowEnd);
  const today = dateKey(p.y, p.m, p.d);
  const todayBlocked = blockedDates.includes(today);

  if (!todayBlocked && minutes >= start && minutes < end) return null;

  const first = !todayBlocked && minutes < start ? 0 : 1;

  for (let i = first; i < 400; i += 1) {
    const day = new Date(Date.UTC(p.y, p.m - 1, p.d + i));
    const y = day.getUTCFullYear();
    const m = day.getUTCMonth() + 1;
    const d = day.getUTCDate();

    if (blockedDates.includes(dateKey(y, m, d))) continue;

    return zonedToUtc(y, m, d, Math.floor(start / 60), start % 60, timeZone);
  }

  return null;
}

/* ------------------------------- misc ------------------------------- */

export function hasPermission(
  user: AuthenticatedUserContext,
  code: string,
): boolean {
  let allowed = false;

  for (const assignment of user.authorization.assignments) {
    for (const grant of assignment.permissions) {
      if (grant.code !== code) continue;
      if (grant.effect === 'deny') return false;

      allowed = true;
    }
  }

  return allowed;
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function rowsOf<T>(result: unknown): T[] {
  return (result as { rows: T[] }).rows;
}

export function asDate(value: Date | string | null): Date | null {
  if (value === null) return null;

  return value instanceof Date ? value : new Date(value);
}

/* ----------------------- message variables and cost ----------------------- */

export interface VarContext {
  customerName: string;
  restaurantName: string;
  couponCode: string | null;
  unsubscribeUrl: string;
  linkUrl: string;
  occasionLabel: string;
}

export function buildVars(ctx: VarContext): Record<string, string> {
  const name = ctx.customerName.trim();

  return {
    customer_name: name,
    first_name: name.split(/\s+/)[0] ?? name,
    restaurant_name: ctx.restaurantName,
    coupon_code: ctx.couponCode ?? '',
    unsubscribe_url: ctx.unsubscribeUrl,
    link_url: ctx.linkUrl,
    occasion_label: ctx.occasionLabel,
  };
}

/* SMS costs one unit per part, the other channels one unit per message */
export function messageCost(
  unitCost: string,
  channel: string,
  body: string,
): { segments: number; cost: string } {
  const segments = channel === 'sms' ? smsSegments(body).segments : 1;

  return { segments, cost: new Decimal(unitCost).times(segments).toFixed(4) };
}

export function fillTemplateUrl(template: string, token: string): string {
  return template.replace('{token}', token);
}
