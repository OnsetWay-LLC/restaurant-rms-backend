import { UnprocessableEntityException } from '@nestjs/common';

import { CNX_TRANSFORMS } from './cnx.types';
import type { MappingRule } from './cnx.types';

/* pure helpers: path access, {{templates}}, field mapping rules */

const BLOCKED = new Set(['__proto__', 'constructor', 'prototype']);
const TOKEN = /\{\{\s*([A-Za-z0-9_.[\]-]+)\s*\}\}/g;
const WHOLE = /^\{\{\s*([A-Za-z0-9_.[\]-]+)\s*\}\}$/;

function segments(path: string): string[] {
  return path
    .replace(/\[(\d+)\]/g, '.$1')
    .split('.')
    .filter((s) => s.length > 0);
}

export function getPath(source: unknown, path: string): unknown {
  let current: unknown = source;

  for (const key of segments(path)) {
    if (BLOCKED.has(key)) return undefined;

    if (Array.isArray(current)) {
      const index = Number(key);

      current = Number.isInteger(index)
        ? (current[index] as unknown)
        : undefined;
    } else if (typeof current === 'object' && current !== null) {
      current = Object.prototype.hasOwnProperty.call(current, key)
        ? (current as Record<string, unknown>)[key]
        : undefined;
    } else {
      return undefined;
    }

    if (current === undefined) return undefined;
  }

  return current;
}

export function setPath(
  target: Record<string, unknown>,
  path: string,
  value: unknown,
): void {
  const keys = segments(path);

  if (keys.length === 0 || keys.some((k) => BLOCKED.has(k))) {
    throw new UnprocessableEntityException({
      code: 'CNX_MAPPING_PATH_INVALID',
      message: `The mapping target "${path}" is not allowed.`,
    });
  }

  let node: Record<string, unknown> = target;

  for (let i = 0; i < keys.length - 1; i += 1) {
    const existing = node[keys[i]];

    if (
      typeof existing !== 'object' ||
      existing === null ||
      Array.isArray(existing)
    ) {
      node[keys[i]] = {};
    }

    node = node[keys[i]] as Record<string, unknown>;
  }

  node[keys[keys.length - 1]] = value;
}

function asText(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean')
    return String(value);

  return JSON.stringify(value);
}

/*
 * "{{input.id}}" alone keeps the original type (number, object...); inside a
 * longer text it is replaced by its text. Objects and arrays are rendered
 * recursively. Unknown paths become "" (or undefined when alone).
 */
export function renderTemplate(
  template: unknown,
  context: Record<string, unknown>,
): unknown {
  if (typeof template === 'string') {
    const whole = WHOLE.exec(template);

    if (whole) return getPath(context, whole[1]);

    return template.replace(TOKEN, (_m, path: string) =>
      asText(getPath(context, path)),
    );
  }

  if (Array.isArray(template))
    return template.map((t) => renderTemplate(t, context));

  if (typeof template === 'object' && template !== null) {
    const out: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(template)) {
      if (BLOCKED.has(key)) continue;

      const rendered = renderTemplate(value, context);

      if (rendered !== undefined) out[key] = rendered;
    }

    return out;
  }

  return template;
}

/* the same rendering for a URL path: every value is URL-encoded */
export function renderPath(
  path: string,
  context: Record<string, unknown>,
): string {
  return path.replace(TOKEN, (_m, p: string) =>
    encodeURIComponent(asText(getPath(context, p))),
  );
}

function transform(value: unknown, kind: MappingRule['transform']): unknown {
  switch (kind) {
    case 'string':
      return asText(value);
    case 'number': {
      const n = typeof value === 'number' ? value : Number(asText(value));

      return Number.isFinite(n) ? n : null;
    }
    case 'boolean':
      return value === true || value === 'true' || value === 1 || value === '1';
    case 'upper':
      return asText(value).toUpperCase();
    case 'lower':
      return asText(value).toLowerCase();
    case 'trim':
      return asText(value).trim();
    case 'iso_date': {
      const d = new Date(asText(value));

      return Number.isNaN(d.getTime()) ? null : d.toISOString();
    }
    case 'json':
      return typeof value === 'string' ? value : JSON.stringify(value);
    default:
      return value;
  }
}

export function validateRules(rules: MappingRule[]): void {
  for (const rule of rules) {
    if (!rule.to || segments(rule.to).some((k) => BLOCKED.has(k))) {
      throw new UnprocessableEntityException({
        code: 'CNX_MAPPING_PATH_INVALID',
        message: `The mapping target "${rule.to}" is not allowed.`,
      });
    }

    if (rule.transform && !CNX_TRANSFORMS.includes(rule.transform)) {
      throw new UnprocessableEntityException({
        code: 'CNX_MAPPING_TRANSFORM_INVALID',
        message: `Unknown transform "${rule.transform}".`,
      });
    }

    if (
      rule.from === undefined &&
      rule.value === undefined &&
      rule.default === undefined
    ) {
      throw new UnprocessableEntityException({
        code: 'CNX_MAPPING_SOURCE_MISSING',
        message: `The mapping for "${rule.to}" needs from, value or default.`,
      });
    }
  }
}

/* builds a new object from `source` following the rules */
export function applyMapping(
  source: unknown,
  rules: MappingRule[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};

  for (const rule of rules) {
    let value: unknown =
      rule.from !== undefined ? getPath(source, rule.from) : rule.value;

    if (value === undefined || value === null || value === '')
      value = rule.default;

    if (value === undefined || value === null) {
      if (rule.required) {
        throw new UnprocessableEntityException({
          code: 'CNX_FIELD_REQUIRED',
          message: `"${rule.from ?? rule.to}" is required by the endpoint mapping.`,
        });
      }

      continue;
    }

    setPath(out, rule.to, transform(value, rule.transform));
  }

  return out;
}
