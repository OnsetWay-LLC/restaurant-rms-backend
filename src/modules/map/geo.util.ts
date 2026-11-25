import type { TravelMode } from './map.constants';
import type { GeoPoint, MatrixCell } from './map.types';

const EARTH_RADIUS_M = 6371008.8;

function rad(deg: number): number {
  return (deg * Math.PI) / 180;
}

/* great-circle distance in metres */
export function haversineM(a: GeoPoint, b: GeoPoint): number {
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;

  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function isValidPoint(lat: number, lng: number): boolean {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180 &&
    !(lat === 0 && lng === 0)
  );
}

export const MODE_SPEED_KMH: Record<TravelMode, number> = {
  driving: 30,
  bicycling: 15,
  walking: 5,
};

/*
 * The no-network estimate: straight line x detour factor, travelled at an
 * average speed. Used by the mock provider and as the last-resort fallback.
 */
export function estimateCell(
  a: GeoPoint,
  b: GeoPoint,
  mode: TravelMode,
  detourFactor = 1.3,
  speedKmh?: number,
): MatrixCell {
  const distance = Math.round(haversineM(a, b) * detourFactor);
  const speed = (speedKmh ?? MODE_SPEED_KMH[mode]) / 3.6;

  return { distance_m: distance, duration_s: Math.round(distance / speed) };
}

export function estimateMatrix(
  origins: GeoPoint[],
  destinations: GeoPoint[],
  mode: TravelMode,
  detourFactor = 1.3,
  speedKmh?: number,
): MatrixCell[][] {
  return origins.map((o) =>
    destinations.map((d) => estimateCell(o, d, mode, detourFactor, speedKmh)),
  );
}

export function roundTo(value: number, digits: number): number {
  const p = 10 ** digits;

  return Math.round(value * p) / p;
}

/* keeps at most `max` points (first and last always kept) */
export function thin<T>(points: T[], max: number): T[] {
  if (points.length <= max || max < 2) return points;

  const out: T[] = [];
  const step = (points.length - 1) / (max - 1);

  for (let i = 0; i < max; i += 1) {
    out.push(points[Math.round(i * step)]);
  }

  return out;
}

export interface OptimizedOrder {
  order: number[];
  total_distance_m: number;
}

/*
 * Heuristic stop ordering (BR-MAP-10: advisory only). `matrix` is square:
 * index 0 is the origin, 1..n are the stops. Nearest neighbour, then 2-opt
 * improvement of the open path (or of the closed tour when returning).
 */
export function optimizeOrder(
  matrix: MatrixCell[][],
  returnToOrigin: boolean,
): OptimizedOrder {
  const n = matrix.length - 1;

  if (n <= 0) return { order: [], total_distance_m: 0 };

  const dist = (i: number, j: number): number => matrix[i][j].distance_m;
  const remaining = new Set<number>();

  for (let i = 1; i <= n; i += 1) remaining.add(i);

  const path: number[] = [0];

  while (remaining.size > 0) {
    const last = path[path.length - 1];
    let best = -1;
    let bestD = Number.POSITIVE_INFINITY;

    for (const c of remaining) {
      const d = dist(last, c);

      if (d < bestD) {
        bestD = d;
        best = c;
      }
    }

    path.push(best);
    remaining.delete(best);
  }

  if (returnToOrigin) path.push(0);

  const length = (p: number[]): number => {
    let total = 0;

    for (let i = 0; i < p.length - 1; i += 1) total += dist(p[i], p[i + 1]);

    return total;
  };

  let improved = true;
  let guard = 0;

  while (improved && guard < 50) {
    improved = false;
    guard += 1;

    for (let i = 1; i < path.length - 1; i += 1) {
      for (let k = i + 1; k < path.length - (returnToOrigin ? 1 : 0); k += 1) {
        const candidate = [
          ...path.slice(0, i),
          ...path.slice(i, k + 1).reverse(),
          ...path.slice(k + 1),
        ];

        if (length(candidate) + 1e-9 < length(path)) {
          path.splice(0, path.length, ...candidate);
          improved = true;
        }
      }
    }
  }

  const order = path.filter((i) => i !== 0);

  return { order, total_distance_m: Math.round(length(path)) };
}
