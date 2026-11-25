import Decimal from 'decimal.js';

import {
  collectRefs,
  ExpressionError,
  parseExpression,
} from './tax-expression';
import { BOX_SECTIONS, DATA_SOURCES, TAX_KINDS } from './tax-engine.types';
import type {
  BoxDef,
  CellSpec,
  DataSourceCode,
  TemplateDef,
} from './tax-engine.types';
import { SOURCE_BY_CODE } from './tax-source-catalog';

export interface TemplateIssue {
  severity: 'error' | 'warning';
  code: string;
  box?: string;
  message: string;
}

const CODE_RE = /^[A-Z][A-Z0-9_]{1,39}$/;
const KEY_RE = /^[A-Za-z0-9._-]{1,12}$/;
const COUNTRY_RE = /^[A-Z]{2}$/;
const AMOUNT_RE = /^-?\d{1,14}(\.\d{1,4})?$/;
const MAX_BOXES = 200;

type Col = 'value' | 'tax';

/*
 * Pure validation of a template definition before it is saved or
 * activated: structure, data sources, rate columns, formulas (parsed,
 * references resolved, no circular reference).
 */
export function validateTemplate(def: TemplateDef): TemplateIssue[] {
  const issues: TemplateIssue[] = [];
  const err = (code: string, message: string, box?: string): void => {
    issues.push({ severity: 'error', code, message, ...(box ? { box } : {}) });
  };
  const warn = (code: string, message: string, box?: string): void => {
    issues.push({
      severity: 'warning',
      code,
      message,
      ...(box ? { box } : {}),
    });
  };

  if (!CODE_RE.test(def.code))
    err(
      'BAD_CODE',
      'Code must be 2-40 characters: capital letters, digits, underscore, starting with a letter.',
    );
  if (!Number.isInteger(def.version) || def.version < 1)
    err('BAD_VERSION', 'Version must be a positive integer.');
  if (!COUNTRY_RE.test(def.country_code))
    err(
      'BAD_COUNTRY',
      'Country must be a two-letter code (ZZ for a generic template).',
    );
  if (!TAX_KINDS.includes(def.tax_kind))
    err('BAD_TAX_KIND', `Tax kind must be one of ${TAX_KINDS.join(', ')}.`);
  if (def.name_ar.trim() === '' || def.name_en.trim() === '')
    err('NAME_REQUIRED', 'Arabic and English names are required.');

  if (
    def.period_months !== null &&
    ![1, 2, 3, 4, 6, 12].includes(def.period_months)
  ) {
    err(
      'BAD_PERIOD',
      'Period months must be 1, 2, 3, 4, 6 or 12 (or empty to use the owner tax setup).',
    );
  }

  const due = def.due_date_rule;

  if (due.type === 'days_after_period_end') {
    if (
      !Number.isInteger(due.days) ||
      (due.days ?? -1) < 0 ||
      (due.days ?? 0) > 366
    )
      err(
        'BAD_DUE_RULE',
        'days_after_period_end needs days between 0 and 366.',
      );
  } else if (
    due.type === 'end_of_month_after' ||
    due.type === 'months_after_same_day'
  ) {
    if (
      !Number.isInteger(due.months) ||
      (due.months ?? -1) < 0 ||
      (due.months ?? 0) > 12
    )
      err('BAD_DUE_RULE', `${due.type} needs months between 0 and 12.`);
  } else {
    err('BAD_DUE_RULE', 'Unknown due date rule.');
  }

  if (def.penalty_rule) {
    const rate = Number(def.penalty_rule.rate_per_week);

    if (!Number.isFinite(rate) || rate < 0 || rate > 1)
      err(
        'BAD_PENALTY',
        'Penalty rate per week must be a fraction between 0 and 1.',
      );
  }

  if (def.boxes.length === 0)
    err('NO_BOXES', 'A template needs at least one box.');
  if (def.boxes.length > MAX_BOXES)
    err('TOO_MANY_BOXES', `A template has at most ${MAX_BOXES} boxes.`);

  const byKey = new Map<string, BoxDef>();

  for (const box of def.boxes) {
    if (!KEY_RE.test(box.key))
      err(
        'BAD_BOX_KEY',
        'A box key is 1-12 characters: letters, digits, dot, dash, underscore.',
        box.key,
      );
    if (byKey.has(box.key))
      err('DUPLICATE_BOX', `Box ${box.key} appears twice.`, box.key);

    byKey.set(box.key, box);

    if (!BOX_SECTIONS.includes(box.section))
      err(
        'BAD_SECTION',
        `Section must be one of ${BOX_SECTIONS.join(', ')}.`,
        box.key,
      );
    if (!Number.isInteger(box.sort_order))
      err('BAD_SORT', 'sort_order must be an integer.', box.key);
    if (box.label_ar.trim() === '' || box.label_en.trim() === '')
      err('LABEL_REQUIRED', 'Arabic and English labels are required.', box.key);
    if (!box.value && !box.tax)
      err(
        'BOX_WITHOUT_COLUMN',
        'A box needs a value column, a tax column or both.',
        box.key,
      );
  }

  const hasCol = (key: string, col: Col): boolean => {
    const box = byKey.get(key);

    return box !== undefined && box[col] !== null;
  };

  const edges = new Map<string, string[]>();

  const checkSpec = (box: BoxDef, col: Col, spec: CellSpec): void => {
    const id = `${col}:${box.key}`;

    if (spec.default !== undefined && !AMOUNT_RE.test(spec.default)) {
      err(
        'BAD_DEFAULT',
        'default must be a number with up to 4 decimals.',
        box.key,
      );
    }

    switch (spec.kind) {
      case 'data': {
        const source = spec.source;

        if (!source || !(DATA_SOURCES as readonly string[]).includes(source)) {
          err(
            'UNKNOWN_SOURCE',
            `Unknown data source "${String(source)}".`,
            box.key,
          );
          break;
        }

        const info = SOURCE_BY_CODE.get(source);

        if (info && !info.columns.includes(col)) {
          err(
            'SOURCE_HAS_NO_COLUMN',
            `${source} gives no ${col} figure.`,
            box.key,
          );
        }

        const rates = spec.params?.rates;

        if (rates !== undefined) {
          if (info && !info.accepts_rates)
            err('SOURCE_NO_RATES', `${source} does not take rates.`, box.key);

          if (Array.isArray(rates)) {
            if (
              rates.length === 0 ||
              rates.some((r) => !Number.isFinite(r) || r < 0 || r > 100)
            ) {
              err(
                'BAD_RATES',
                'rates must be numbers between 0 and 100.',
                box.key,
              );
            }
          } else if (rates !== 'other' && rates !== 'all') {
            err(
              'BAD_RATES',
              'rates must be a list, "other" or "all".',
              box.key,
            );
          }
        } else if (info?.accepts_rates) {
          warn(
            'RATES_MISSING',
            `${source} without rates takes every rate.`,
            box.key,
          );
        }

        const target = spec.params?.target;

        if (target !== undefined) {
          if (info && !info.accepts_target)
            err(
              'SOURCE_NO_TARGET',
              `${source} does not take a target.`,
              box.key,
            );
          if (!['inventory', 'asset', 'expense'].includes(target))
            err(
              'BAD_TARGET',
              'target must be inventory, asset or expense.',
              box.key,
            );
        }

        break;
      }
      case 'formula': {
        if (!spec.expr) {
          err(
            'FORMULA_REQUIRED',
            'A formula box needs an expression.',
            box.key,
          );
          break;
        }

        try {
          const refs = collectRefs(parseExpression(spec.expr));
          const deps: string[] = [];

          for (const key of refs.value) {
            if (!hasCol(key, 'value'))
              err(
                'UNKNOWN_REFERENCE',
                `V("${key}") refers to a box or column that does not exist.`,
                box.key,
              );
            deps.push(`value:${key}`);
          }

          for (const key of refs.tax) {
            if (!hasCol(key, 'tax'))
              err(
                'UNKNOWN_REFERENCE',
                `T("${key}") refers to a box or column that does not exist.`,
                box.key,
              );
            deps.push(`tax:${key}`);
          }

          edges.set(id, deps);
        } catch (error) {
          err(
            error instanceof ExpressionError ? error.code : 'BAD_FORMULA',
            error instanceof Error ? error.message : 'Bad formula.',
            box.key,
          );
        }

        break;
      }
      case 'prior': {
        const priorBox = spec.prior_box ?? box.key;
        const priorCol = spec.prior_col ?? col;

        if (!hasCol(priorBox, priorCol)) {
          err(
            'UNKNOWN_PRIOR_BOX',
            `prior_box ${priorBox} (${priorCol}) does not exist in this template.`,
            box.key,
          );
        }

        if (
          spec.prior_fallback !== undefined &&
          !['gl_opening_credit', 'zero'].includes(spec.prior_fallback)
        ) {
          err(
            'BAD_PRIOR_FALLBACK',
            'prior_fallback must be gl_opening_credit or zero.',
            box.key,
          );
        }

        break;
      }
      case 'constant':
        if (spec.constant === undefined || !AMOUNT_RE.test(spec.constant))
          err('BAD_CONSTANT', 'constant must be a number.', box.key);
        break;
      case 'manual':
        break;
      default:
        err(
          'UNKNOWN_KIND',
          `Unknown cell kind "${String(spec.kind)}".`,
          box.key,
        );
    }
  };

  for (const box of def.boxes) {
    if (box.value) checkSpec(box, 'value', box.value);
    if (box.tax) checkSpec(box, 'tax', box.tax);
  }

  /* each rate is claimed by one box per source (and target) */
  const claims = new Map<string, string>();

  for (const box of def.boxes) {
    for (const col of ['value', 'tax'] as const) {
      const spec = box[col];
      const rates = spec?.params?.rates;

      if (!spec || spec.kind !== 'data' || !Array.isArray(rates)) continue;

      for (const rate of rates) {
        const claim = `${String(spec.source)}|${spec.params?.target ?? ''}|${new Decimal(rate).toFixed(4)}`;
        const other = claims.get(claim);

        if (other !== undefined && other !== box.key) {
          err(
            'RATE_CLAIMED_TWICE',
            `Rate ${rate}% of ${String(spec.source)} is already taken by box ${other}.`,
            box.key,
          );
        }

        claims.set(claim, box.key);
      }
    }
  }

  const groups = new Map<string, number>();

  for (const box of def.boxes) {
    if (box.manual_group)
      groups.set(box.manual_group, (groups.get(box.manual_group) ?? 0) + 1);
  }

  for (const [group, n] of groups) {
    if (n < 2)
      warn('GROUP_OF_ONE', `manual_group "${group}" has a single box.`);
  }

  /* net payable, checks, carry */
  const topLevel = (label: string, expr: string): void => {
    try {
      const refs = collectRefs(parseExpression(expr));

      for (const key of refs.value)
        if (!hasCol(key, 'value'))
          err('UNKNOWN_REFERENCE', `${label}: V("${key}") does not exist.`);
      for (const key of refs.tax)
        if (!hasCol(key, 'tax'))
          err('UNKNOWN_REFERENCE', `${label}: T("${key}") does not exist.`);
    } catch (error) {
      err(
        error instanceof ExpressionError ? error.code : 'BAD_FORMULA',
        `${label}: ${error instanceof Error ? error.message : 'bad formula'}`,
      );
    }
  };

  topLevel('net_payable_expr', def.net_payable_expr);

  const codes = new Set<string>();

  for (const check of def.checks) {
    if (!/^[A-Z][A-Z0-9_]{1,59}$/.test(check.code))
      err('BAD_CHECK_CODE', `Check code "${check.code}" is not valid.`);
    if (codes.has(check.code))
      err('DUPLICATE_CHECK', `Check ${check.code} appears twice.`);

    codes.add(check.code);
    topLevel(`check ${check.code}`, check.expr);
  }

  if (def.carry_box !== null && !hasCol(def.carry_box, 'tax')) {
    err('UNKNOWN_CARRY_BOX', `carry_box ${def.carry_box} needs a tax column.`);
  }

  /* circular references */
  const state = new Map<string, 1 | 2>();
  const visit = (id: string, path: string[]): void => {
    if (state.get(id) === 2) return;

    if (state.get(id) === 1) {
      err(
        'CIRCULAR_REFERENCE',
        `Circular reference: ${[...path, id].join(' -> ')}.`,
        id.split(':')[1],
      );

      return;
    }

    state.set(id, 1);

    for (const next of edges.get(id) ?? []) visit(next, [...path, id]);

    state.set(id, 2);
  };

  for (const id of edges.keys()) visit(id, []);

  return issues;
}

export const hasErrors = (issues: TemplateIssue[]): boolean =>
  issues.some((i) => i.severity === 'error');

export const isDataSource = (value: string): value is DataSourceCode =>
  (DATA_SOURCES as readonly string[]).includes(value);
