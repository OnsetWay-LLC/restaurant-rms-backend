import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';

/* the pass type id written into the UNSIGNED mock passes (never accepted by iOS) */
export const MOCK_PASS_TYPE_ID = 'pass.example.invalid.geo';

const EPHEMERAL_KEY = randomBytes(32);

/* true when MKT_SECRET_KEY is set: pass update tokens then survive a restart */
export function passKeyIsStable(): boolean {
  const raw = process.env.MKT_SECRET_KEY;

  return raw !== undefined && raw.length >= 16;
}

function passKey(): Buffer {
  const raw = process.env.MKT_SECRET_KEY;

  if (raw && raw.length >= 16) {
    return createHash('sha256').update(`geo-pkpass:${raw}`).digest();
  }

  /* no secret configured: tokens work until the process restarts */
  return EPHEMERAL_KEY;
}

/*
 * The Apple "authenticationToken" of one pass. It is derived from the serial
 * number (HMAC), so it never has to be stored: the pass file carries it and the
 * web service recomputes it. 40 hex characters (Apple needs 16 or more).
 */
export function passAuthToken(serial: string): string {
  return createHmac('sha256', passKey())
    .update(`apple-pass:${serial}`)
    .digest('hex')
    .slice(0, 40);
}

export function verifyPassAuthToken(serial: string, given: string): boolean {
  const expected = Buffer.from(passAuthToken(serial), 'utf8');
  const actual = Buffer.from(given, 'utf8');

  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/* "Authorization: ApplePass <token>" -> token */
export function applePassToken(header: string | undefined): string | null {
  if (!header) return null;

  const match = /^ApplePass\s+([A-Za-z0-9._-]{16,200})$/.exec(header.trim());

  return match ? match[1] : null;
}

export interface PngInfo {
  width: number;
  height: number;
}

const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

/* reads width / height from the IHDR chunk; null when the bytes are not a PNG */
export function readPngInfo(data: Buffer): PngInfo | null {
  if (data.length < 33) return null;
  if (!data.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  if (data.subarray(12, 16).toString('ascii') !== 'IHDR') return null;

  const width = data.readUInt32BE(16);
  const height = data.readUInt32BE(20);

  if (width < 1 || height < 1 || width > 20000 || height > 20000) return null;

  return { width, height };
}

/* the update tag of the Apple web service: milliseconds of the last change */
export function updateTag(date: Date): string {
  return String(date.getTime());
}

export function parseUpdateTag(tag: string | undefined): Date | null {
  if (!tag || !/^\d{1,15}$/.test(tag)) return null;

  return new Date(Number(tag));
}

/* HTTP dates have a one second resolution */
export function floorToSecond(date: Date): number {
  return Math.floor(date.getTime() / 1000) * 1000;
}
