import { isValidPoint } from '../geo.util';

export interface ParsedPoint {
  latitude: number;
  longitude: number;
}

/* the answer of the URL parser */
export type ParseResult =
  | { kind: 'point'; point: ParsedPoint }
  | { kind: 'name-only' }
  | { kind: 'none' };

const NUM = String.raw`-?\d{1,3}(?:\.\d+)?`;

function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function toPoint(lat: string, lng: string): ParsedPoint | null {
  const latitude = Number(lat);
  const longitude = Number(lng);

  if (!isValidPoint(latitude, longitude)) {
    return null;
  }

  return { latitude: round6(latitude), longitude: round6(longitude) };
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, ' '));
  } catch {
    return value;
  }
}

/* the LAST match of a global regex */
function lastMatch(text: string, pattern: RegExp): RegExpExecArray | null {
  let found: RegExpExecArray | null = null;

  for (const match of text.matchAll(pattern)) {
    found = match;
  }

  return found;
}

const PAIR = new RegExp(String.raw`^\s*(${NUM})\s*,\s*(${NUM})\s*$`);

function fromPair(text: string): ParsedPoint | null {
  const match = PAIR.exec(text);

  return match ? toPoint(match[1], match[2]) : null;
}

/*
 * Reads a point out of a Google Maps URL (no network). Order:
 * !3d!4d (last) -> embed !2d!3d -> q|query|ll|destination|daddr|center ->
 * /dir/ last stop -> a "lat,lng" path segment -> /@lat,lng,z.
 */
export function parseMapUrl(raw: string): ParseResult {
  let url: URL;

  try {
    url = new URL(raw);
  } catch {
    return { kind: 'none' };
  }

  const decodedPath = safeDecode(url.pathname);
  const whole = `${decodedPath}${safeDecode(url.search)}${safeDecode(url.hash)}`;

  /* 1. the pin: !3d<lat>!4d<lng>, the last one wins */
  const pin = lastMatch(whole, new RegExp(`!3d(${NUM})!4d(${NUM})`, 'g'));

  if (pin) {
    const point = toPoint(pin[1], pin[2]);

    if (point) return { kind: 'point', point };
  }

  /* 2. the embed form: !2d<lng>!3d<lat> */
  const embed = lastMatch(whole, new RegExp(`!2d(${NUM})!3d(${NUM})`, 'g'));

  if (embed) {
    const point = toPoint(embed[2], embed[1]);

    if (point) return { kind: 'point', point };
  }

  /* 3. query parameters */
  for (const key of ['q', 'query', 'll', 'destination', 'daddr', 'center']) {
    const value = url.searchParams.get(key);

    if (!value) continue;

    const point = fromPair(value);

    if (point) return { kind: 'point', point };
  }

  /* 4. directions: /dir/a/b/c, the last stop */
  const segments = decodedPath.split('/').filter(Boolean);
  const dirAt = segments.indexOf('dir');

  if (dirAt >= 0) {
    const stops = segments
      .slice(dirAt + 1)
      .filter(
        (segment) => !segment.startsWith('@') && !segment.startsWith('data='),
      );
    const last = stops[stops.length - 1];

    if (last) {
      const point = fromPair(last);

      return point ? { kind: 'point', point } : { kind: 'name-only' };
    }
  }

  /* 5. a path segment that is just "lat,lng" */
  for (const segment of segments) {
    const point = fromPair(segment);

    if (point) return { kind: 'point', point };
  }

  /* 6. the map centre: /@lat,lng,zoom */
  const centre = new RegExp(`/@(${NUM}),(${NUM})(?:,|/|$)`).exec(decodedPath);

  if (centre) {
    const point = toPoint(centre[1], centre[2]);

    if (point) return { kind: 'point', point };
  }

  if (segments.includes('place') || segments.includes('search')) {
    return { kind: 'name-only' };
  }

  return { kind: 'none' };
}

/* the last resort: coordinates inside the HTML of the page */
export function parseMapHtml(html: string): ParsedPoint | null {
  const patterns: [RegExp, boolean][] = [
    [new RegExp(`!3d(${NUM})!4d(${NUM})`, 'g'), false],
    [new RegExp(`@(${NUM}),(${NUM}),\\d`, 'g'), false],
    [new RegExp(`center=(${NUM})(?:%2C|,)(${NUM})`, 'g'), false],
    [new RegExp(`\\[null,null,(${NUM}),(${NUM})\\]`, 'g'), false],
  ];

  for (const [pattern] of patterns) {
    const match = lastMatch(html, pattern);

    if (match) {
      const point = toPoint(match[1], match[2]);

      if (point) return point;
    }
  }

  return null;
}
