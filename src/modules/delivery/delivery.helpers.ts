import {
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from 'node:crypto';
import Decimal from 'decimal.js';

/* ------------------------------ money ----------------------------- */

export function money(value: Decimal.Value): string {
  return new Decimal(value)
    .toDecimalPlaces(4, Decimal.ROUND_HALF_UP)
    .toFixed(4);
}

/*
 * Rounds to the nearest step (e.g. 0.05), half up.
 */
export function roundToStep(
  value: Decimal,
  step: Decimal.Value | null,
): Decimal {
  if (step === null || new Decimal(step).lessThanOrEqualTo(0)) return value;

  return value.div(step).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).mul(step);
}

/* ------------------------------ dates ----------------------------- */

const DATE = /^\d{4}-\d{2}-\d{2}$/;

export function isDate(value: string): boolean {
  return DATE.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
}

export function dayBefore(value: string): string {
  const date = new Date(`${value}T00:00:00Z`);

  date.setUTCDate(date.getUTCDate() - 1);

  return date.toISOString().slice(0, 10);
}

/*
 * Two date ranges overlap (null end = open).
 */
export function rangesOverlap(
  aFrom: string,
  aTo: string | null,
  bFrom: string,
  bTo: string | null,
): boolean {
  return (aTo === null || aTo >= bFrom) && (bTo === null || bTo >= aFrom);
}

/* ------------------------------ geometry -------------------------- */

export type Point = [number, number]; // [lng, lat]

export interface GeoPolygon {
  type: 'Polygon';
  coordinates: Point[][];
}

const EARTH_RADIUS_M = 6371008.8;

export function distanceMeters(a: Point, b: Point): number {
  const rad = Math.PI / 180;
  const dLat = (b[1] - a[1]) * rad;
  const dLng = (b[0] - a[0]) * rad;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a[1] * rad) * Math.cos(b[1] * rad) * Math.sin(dLng / 2) ** 2;

  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/*
 * Ray casting on the outer ring (holes are not supported).
 */
export function pointInPolygon(point: Point, polygon: GeoPolygon): boolean {
  const ring = polygon.coordinates[0] ?? [];
  let inside = false;

  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    const crosses =
      yi > point[1] !== yj > point[1] &&
      point[0] < ((xj - xi) * (point[1] - yi)) / (yj - yi) + xi;

    if (crosses) inside = !inside;
  }

  return inside;
}

/*
 * Checks a GeoJSON polygon sent by the frontend: one closed outer ring
 * of at least 3 distinct points, valid longitudes / latitudes.
 * 422 DLV_INVALID_GEOMETRY { vertex_index } on the first bad vertex.
 */
export function validatePolygon(value: unknown): GeoPolygon {
  const fail = (message: string, vertexIndex?: number): never => {
    throw new UnprocessableEntityException({
      code: 'DLV_INVALID_GEOMETRY',
      message,
      ...(vertexIndex !== undefined ? { vertex_index: vertexIndex } : {}),
    });
  };

  if (typeof value !== 'object' || value === null) {
    return fail('boundary must be a GeoJSON Polygon.');
  }

  const polygon = value as { type?: unknown; coordinates?: unknown };

  if (polygon.type !== 'Polygon' || !Array.isArray(polygon.coordinates)) {
    return fail('boundary must be a GeoJSON Polygon.');
  }

  const ring: unknown = polygon.coordinates[0];

  if (!Array.isArray(ring)) return fail('The polygon has no outer ring.');

  const points: Point[] = [];

  for (const [index, vertex] of (ring as unknown[]).entries()) {
    if (
      !Array.isArray(vertex) ||
      vertex.length < 2 ||
      typeof vertex[0] !== 'number' ||
      typeof vertex[1] !== 'number' ||
      Math.abs(vertex[0]) > 180 ||
      Math.abs(vertex[1]) > 90
    ) {
      return fail('Each vertex is [longitude, latitude].', index);
    }

    points.push([vertex[0], vertex[1]]);
  }

  if (points.length < 4) {
    return fail('A polygon needs at least 3 points plus the closing point.');
  }

  const firstPoint = points[0];
  const lastPoint = points[points.length - 1];

  if (firstPoint[0] !== lastPoint[0] || firstPoint[1] !== lastPoint[1]) {
    return fail(
      'The polygon is not closed: the last point must equal the first.',
      points.length - 1,
    );
  }

  return { type: 'Polygon', coordinates: [points] };
}

export interface ZoneShape {
  zone_type: 'polygon' | 'radius' | 'named_area';
  boundary: GeoPolygon | null;
  radius_m: number | null;
  center: Point | null;
}

export function shapeContains(shape: ZoneShape, point: Point): boolean {
  if (shape.zone_type === 'polygon' && shape.boundary) {
    return pointInPolygon(point, shape.boundary);
  }

  if (shape.zone_type === 'radius' && shape.center && shape.radius_m) {
    return distanceMeters(shape.center, point) <= shape.radius_m;
  }

  return false;
}

function bounds(shape: ZoneShape): [number, number, number, number] | null {
  if (shape.zone_type === 'polygon' && shape.boundary) {
    const ring = shape.boundary.coordinates[0];
    const lngs = ring.map((p) => p[0]);
    const lats = ring.map((p) => p[1]);

    return [
      Math.min(...lngs),
      Math.min(...lats),
      Math.max(...lngs),
      Math.max(...lats),
    ];
  }

  if (shape.zone_type === 'radius' && shape.center && shape.radius_m) {
    const dLat = shape.radius_m / 111320;
    const dLng =
      shape.radius_m /
      (111320 * Math.max(0.01, Math.cos((shape.center[1] * Math.PI) / 180)));

    return [
      shape.center[0] - dLng,
      shape.center[1] - dLat,
      shape.center[0] + dLng,
      shape.center[1] + dLat,
    ];
  }

  return null;
}

/*
 * Share (0..100) of `shape` covered by `other`, estimated on a grid
 * (good enough for the 1% overlap rule, no PostGIS needed).
 */
export function overlapPercent(shape: ZoneShape, other: ZoneShape): number {
  const a = bounds(shape);
  const b = bounds(other);

  if (!a || !b) return 0;
  if (a[2] < b[0] || b[2] < a[0] || a[3] < b[1] || b[3] < a[1]) return 0;

  const steps = 80;
  let inside = 0;
  let both = 0;

  for (let i = 0; i < steps; i += 1) {
    for (let j = 0; j < steps; j += 1) {
      const point: Point = [
        a[0] + ((i + 0.5) / steps) * (a[2] - a[0]),
        a[1] + ((j + 0.5) / steps) * (a[3] - a[1]),
      ];

      if (!shapeContains(shape, point)) continue;

      inside += 1;
      if (shapeContains(other, point)) both += 1;
    }
  }

  return inside === 0 ? 0 : (both / inside) * 100;
}

/* ------------------------------ text ------------------------------ */

/*
 * FR-DLV-015 — Arabic-aware normalisation: no diacritics / tatweel,
 * one alef, ة → ه, ى → ي, lower case, single spaces.
 */
export function normalizeText(value: string): string {
  return value
    .normalize('NFKC')
    .replace(/[ً-ٰٟـ]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/*
 * 1 − Levenshtein distance / longer length, on normalised text.
 */
export function similarity(a: string, b: string): number {
  const x = normalizeText(a);
  const y = normalizeText(b);

  if (x === y) return 1;
  if (!x.length || !y.length) return 0;

  let previous = Array.from({ length: y.length + 1 }, (_, i) => i);

  for (let i = 1; i <= x.length; i += 1) {
    const current = [i];

    for (let j = 1; j <= y.length; j += 1) {
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1),
      );
    }

    previous = current;
  }

  return 1 - previous[y.length] / Math.max(x.length, y.length);
}

/* ------------------------------ secrets --------------------------- */

/*
 * FR-DLV-009 — API keys / webhook secrets are stored encrypted
 * (AES-256-GCM). The key comes from DLV_SECRETS_KEY in .env (any long
 * random text; it is hashed to 32 bytes). Values are never returned.
 */
function secretsKey(): Buffer {
  const raw = process.env.DLV_SECRETS_KEY;

  if (!raw || raw.length < 16) {
    throw new ServiceUnavailableException({
      code: 'DLV_SECRETS_KEY_MISSING',
      message: 'DLV_SECRETS_KEY is not set in the server configuration (.env).',
    });
  }

  return createHash('sha256').update(raw).digest();
}

export function encryptSecret(value: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', secretsKey(), iv);
  const encrypted = Buffer.concat([
    cipher.update(value, 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();

  return [
    'v1',
    iv.toString('base64'),
    tag.toString('base64'),
    encrypted.toString('base64'),
  ].join(':');
}

export function decryptSecret(stored: string): string {
  const [version, iv, tag, data] = stored.split(':');

  if (version !== 'v1' || !iv || !tag || !data) {
    throw new Error('Unknown secret format.');
  }

  const decipher = createDecipheriv(
    'aes-256-gcm',
    secretsKey(),
    Buffer.from(iv, 'base64'),
  );

  decipher.setAuthTag(Buffer.from(tag, 'base64'));

  return Buffer.concat([
    decipher.update(Buffer.from(data, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

export function maskSecret(last4: string | null): string | null {
  return last4 ? `••••••${last4}` : null;
}

/* ------------------------------ errors ---------------------------- */

export function isUniqueViolation(
  error: unknown,
  constraint?: string,
): boolean {
  if (typeof error !== 'object' || error === null) return false;

  const pg = error as { code?: unknown; constraint?: unknown };

  return pg.code === '23505' && (!constraint || pg.constraint === constraint);
}
