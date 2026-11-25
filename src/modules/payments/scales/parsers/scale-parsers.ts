import Decimal from 'decimal.js';

import { WEIGHT_UNITS } from '../scl.types';
import type { ParsedReading, ScaleProtocol, WeightUnit } from '../scl.types';

/*
 * Pure ASCII / binary parsers for the weight lines a scale (or the local
 * bridge agent) forwards. They never throw: an unreadable line is null.
 * The input is capped at 256 characters.
 */
const MAX_INPUT = 256;
const UNIT_FACTOR_TO_KG: Record<WeightUnit, string> = {
  kg: '1',
  g: '0.001',
  lb: '0.45359237',
  oz: '0.028349523125',
};

export function toUnit(text: string | undefined): WeightUnit | null {
  const u = (text ?? '').toLowerCase();

  return (WEIGHT_UNITS as readonly string[]).includes(u)
    ? (u as WeightUnit)
    : null;
}

export function convertWeight(
  value: Decimal.Value,
  from: WeightUnit,
  to: WeightUnit,
): Decimal {
  if (from === to) return new Decimal(value);

  return new Decimal(value)
    .times(UNIT_FACTOR_TO_KG[from])
    .div(UNIT_FACTOR_TO_KG[to]);
}

function cleanNumber(text: string): string | null {
  const t = text.replace(',', '.').replace(/^\+/, '');

  return /^-?\d+(\.\d+)?$/.test(t) ? t : null;
}

function parseGenericAscii(raw: string): ParsedReading | null {
  const m = /([+-]?\d+(?:[.,]\d+)?)\s*(kg|g|lb|oz)?/i.exec(raw);

  if (!m) return null;

  const weight = cleanNumber(m[1]);

  if (weight === null) return null;

  const unstable =
    /(^|[^A-Za-z])(US|UNSTABLE|MOTION)([^A-Za-z]|$)/i.test(raw) ||
    raw.trimStart().startsWith('?');
  const overload =
    /(^|[^A-Za-z])(OL|OVERLOAD)([^A-Za-z]|$)/i.test(raw) || raw.includes('^^^');

  return {
    weight,
    unit: toUnit(m[2]),
    stable: !unstable && !overload,
    overload,
    tare: null,
    net_only: /(^|[^A-Za-z])NT([^A-Za-z]|$)/.test(raw),
  };
}

/* "ST,GS,   0.250kg" / "US,NT,  1.2kg" / "OL,GS," */
function parseCasStandard(raw: string): ParsedReading | null {
  const m =
    /^\s*(ST|US|OL),\s*(GS|NT),\s*([+-]?\d+(?:\.\d+)?)\s*(kg|g|lb|oz)?\s*$/i.exec(
      raw,
    );

  if (!m) {
    return /^\s*OL\s*,/i.test(raw)
      ? {
          weight: '0',
          unit: null,
          stable: false,
          overload: true,
          tare: null,
          net_only: false,
        }
      : null;
  }

  const state = m[1].toUpperCase();

  return {
    weight: m[3].replace(/^\+/, ''),
    unit: toUnit(m[4]),
    stable: state === 'ST',
    overload: state === 'OL',
    tare: null,
    net_only: m[2].toUpperCase() === 'NT',
  };
}

/* Mettler SICS: "S S      0.250 kg" stable, "S D 0.251 kg" dynamic, "S +" / "S -" over / under range, "S I" busy */
function parseMettlerSics(raw: string): ParsedReading | null {
  const m = /^\s*S\s+([SD])\s+([+-]?\d+(?:\.\d+)?)\s*(kg|g|lb|oz)\s*$/i.exec(
    raw,
  );

  if (m) {
    return {
      weight: m[2].replace(/^\+/, ''),
      unit: toUnit(m[3]),
      stable: m[1].toUpperCase() === 'S',
      overload: false,
      tare: null,
      net_only: false,
    };
  }

  if (/^\s*S\s+\+\s*$/i.test(raw)) {
    return {
      weight: '0',
      unit: null,
      stable: false,
      overload: true,
      tare: null,
      net_only: false,
    };
  }

  return null;
}

/*
 * Toledo "8217" continuous output (best effort - confirm against the
 * indicator manual, or use custom_regex):
 *   STX, SWA, SWB, SWC, 6 digits indicated weight, 6 digits tare, CR [, checksum]
 * SWA bits 0-2 = decimal point position, SWB bit0 net, bit1 negative, bit2
 * over/under range, bit3 motion, bit4 kg(1)/lb(0).
 */
export function parseToledo8217(
  buf: Buffer,
  defaultUnit: WeightUnit | null,
): ParsedReading | null {
  const start = buf.indexOf(0x02);

  if (start < 0 || buf.length < start + 16) return null;

  const swa = buf[start + 1];
  const swb = buf[start + 2];
  const weightDigits = buf.subarray(start + 4, start + 10).toString('ascii');
  const tareDigits = buf.subarray(start + 10, start + 16).toString('ascii');

  if (!/^\d{6}$/.test(weightDigits) || !/^\d{6}$/.test(tareDigits)) return null;

  const decimals = [-2, -1, 0, 1, 2, 3, 4, 5][swa & 0x07];
  const scale = (digits: string): Decimal =>
    new Decimal(digits).div(new Decimal(10).pow(decimals));
  let weight = scale(weightDigits);
  let tare = scale(tareDigits);

  if ((swb & 0x02) !== 0) weight = weight.negated();
  if (tare.isZero()) tare = new Decimal(0);

  const overload = (swb & 0x04) !== 0;
  const motion = (swb & 0x08) !== 0;

  return {
    weight: weight.toString(),
    unit: defaultUnit ?? ((swb & 0x10) !== 0 ? 'kg' : 'lb'),
    stable: !motion && !overload,
    overload,
    tare: tare.isZero() ? null : tare.toString(),
    net_only: (swb & 0x01) !== 0,
  };
}

export function compileCustomPattern(pattern: unknown): RegExp | null {
  if (
    typeof pattern !== 'string' ||
    pattern.length === 0 ||
    pattern.length > 200
  )
    return null;

  /* crude ReDoS guard: a quantified group followed by another quantifier */
  if (/(\+|\*|\{\d*,?\d*\})\)?(\+|\*|\{)/.test(pattern)) return null;

  try {
    const re = new RegExp(pattern, 'i');

    return re;
  } catch {
    return null;
  }
}

/*
 * custom_regex config: { pattern: "^(?<stable>ST|US),(?<weight>[-0-9.]+)(?<unit>kg|g)",
 *   stable_values: ["ST"], divisor: 1 }
 * Named groups: weight (required), unit, stable, tare.
 */
function parseCustom(
  raw: string,
  config: Record<string, unknown>,
): ParsedReading | null {
  const re = compileCustomPattern(config.pattern);

  if (!re) return null;

  const m = re.exec(raw);
  const groups = m?.groups;

  if (!groups || groups.weight === undefined) return null;

  let weight = cleanNumber(groups.weight);

  if (weight === null) return null;

  const divisor =
    typeof config.divisor === 'number' && config.divisor > 0
      ? config.divisor
      : 1;

  if (divisor !== 1) weight = new Decimal(weight).div(divisor).toString();

  const stableValues = Array.isArray(config.stable_values)
    ? config.stable_values
        .filter((v): v is string => typeof v === 'string')
        .map((v) => v.toUpperCase())
    : ['ST', 'S', 'STABLE'];
  const stable =
    groups.stable === undefined
      ? true
      : stableValues.includes(groups.stable.toUpperCase());

  return {
    weight,
    unit: toUnit(groups.unit),
    stable,
    overload: false,
    tare: groups.tare !== undefined ? cleanNumber(groups.tare) : null,
    net_only: false,
  };
}

export function parseScaleInput(
  protocol: ScaleProtocol,
  input: { raw?: string; raw_b64?: string },
  config: Record<string, unknown>,
  defaultUnit: WeightUnit | null,
): ParsedReading | null {
  if (protocol === 'toledo_8217') {
    const buf = input.raw_b64
      ? Buffer.from(input.raw_b64, 'base64')
      : input.raw
        ? Buffer.from(input.raw, 'latin1')
        : null;

    return buf && buf.length <= MAX_INPUT
      ? parseToledo8217(buf, defaultUnit)
      : null;
  }

  const text =
    input.raw ??
    (input.raw_b64
      ? Buffer.from(input.raw_b64, 'base64').toString('latin1')
      : null);

  if (text === null || text.length > MAX_INPUT) return null;

  const line = text
    .split(String.fromCharCode(2))
    .join(' ')
    .split(String.fromCharCode(3))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();

  switch (protocol) {
    case 'generic_ascii':
      return parseGenericAscii(line);
    case 'cas_standard':
      return parseCasStandard(line);
    case 'mettler_sics':
      return parseMettlerSics(line);
    case 'custom_regex':
      return parseCustom(line, config);
    default:
      return null;
  }
}
