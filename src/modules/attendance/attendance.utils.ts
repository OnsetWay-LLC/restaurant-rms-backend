import { UnprocessableEntityException } from '@nestjs/common';
import { BlockList, isIP } from 'node:net';

/*
 * "1.2.3.4" or "1.2.3.0/24" (IPv4 / IPv6). Throws 422 on a bad entry.
 */
export function buildBlockList(entries: string[]): BlockList {
  const list = new BlockList();

  for (const raw of entries) {
    const entry = raw.trim();
    const [address, prefixText] = entry.split('/');
    const family = isIP(address ?? '');

    if (!address || family === 0) {
      throw invalidIp(entry);
    }

    const type = family === 6 ? 'ipv6' : 'ipv4';

    if (prefixText === undefined) {
      list.addAddress(address, type);
      continue;
    }

    const prefix = Number(prefixText);
    const max = family === 6 ? 128 : 32;

    if (!Number.isInteger(prefix) || prefix < 0 || prefix > max) {
      throw invalidIp(entry);
    }

    list.addSubnet(address, prefix, type);
  }

  return list;
}

function invalidIp(entry: string): UnprocessableEntityException {
  return new UnprocessableEntityException({
    code: 'INVALID_IP_ENTRY',
    message: `"${entry}" is not a valid IP address or CIDR range.`,
  });
}

/*
 * Request IP → plain address ("::ffff:1.2.3.4" → "1.2.3.4").
 */
export function normalizeIp(ip: string | undefined): string | null {
  if (!ip) return null;

  const value = ip.startsWith('::ffff:') ? ip.slice(7) : ip;

  return isIP(value) ? value : null;
}

export function isIpAllowed(ip: string | null, entries: string[]): boolean {
  if (!ip || entries.length === 0) return false;

  const list = buildBlockList(entries);

  return list.check(ip, isIP(ip) === 6 ? 'ipv6' : 'ipv4');
}

/*
 * Great-circle distance in meters.
 */
export function distanceMeters(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
): number {
  const r = 6371000;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;

  return Math.round(2 * r * Math.asin(Math.sqrt(a)));
}

export function minutesBetween(from: Date, to: Date): number {
  return Math.floor((to.getTime() - from.getTime()) / 60000);
}

/*
 * "HH:MM" or "HH:MM:SS" → minutes after midnight.
 */
export function timeToMinutes(value: string): number {
  const [h, m] = value.split(':');

  return Number(h) * 60 + Number(m);
}

/*
 * Length of a shift in minutes (end ≤ start → next day).
 */
export function shiftLength(start: string, end: string): number {
  const s = timeToMinutes(start);
  const e = timeToMinutes(end);

  return e > s ? e - s : e + 1440 - s;
}

export function addDays(date: string, days: number): string {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);

  return value.toISOString().slice(0, 10);
}

export function daysBetween(from: string, to: string): number {
  return Math.round(
    (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) /
      86400000,
  );
}

/*
 * 62 days at most for range queries.
 */
export function assertRange(from: string, to: string, maxDays = 62): void {
  const span = daysBetween(from, to);

  if (span < 0) {
    throw new UnprocessableEntityException({
      code: 'INVALID_DATE_RANGE',
      message: 'date_to cannot be before date_from.',
    });
  }

  if (span + 1 > maxDays) {
    throw new UnprocessableEntityException({
      code: 'DATE_RANGE_TOO_LONG',
      message: `The date range is limited to ${maxDays} days.`,
    });
  }
}

export function dayOfWeekOf(date: string): number {
  return new Date(`${date}T00:00:00Z`).getUTCDay();
}
