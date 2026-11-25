import Decimal from 'decimal.js';

import type {
  BoxFigure,
  BoxSource,
  Warning,
} from '../tax-returns/tax-return.types';

import {
  collectRefs,
  evaluate,
  ExpressionError,
  parseExpression,
} from './tax-expression';
import type { ExprNode } from './tax-expression';
import type {
  BoxDef,
  CellSpec,
  CustomsLineFact,
  DataSourceCode,
  EngineBox,
  EngineResult,
  ManualInputs,
  ReturnFacts,
  SourceParams,
  SpecialLineFact,
  TemplateDef,
} from './tax-engine.types';
import { RATE_SOURCES } from './tax-source-catalog';

const DP = 4;
const Z = new Decimal(0);
const fmt = (value: Decimal): string => value.toFixed(DP);
const sum = (values: Decimal[]): Decimal =>
  values.reduce((total, value) => total.plus(value), Z);

interface RateRow {
  rate: string;
  value: string;
  tax: string;
}

/* the figures one source gives; a null column is "no figure available" */
interface Fig {
  value: Decimal | null;
  tax: Decimal | null;
  source: BoxSource;
  rates?: RateRow[];
}

interface Cell {
  amount: Decimal | null;
  source: BoxSource;
}

type Column = 'value' | 'tax';

/* ------------------------------------------------------------------ */
/* rate columns                                                         */
/* ------------------------------------------------------------------ */

function explicitRates(def: TemplateDef, source: DataSourceCode): Decimal[] {
  const out: Decimal[] = [];

  for (const box of def.boxes) {
    for (const spec of [box.value, box.tax]) {
      const rates = spec?.params?.rates;

      if (
        spec &&
        spec.kind === 'data' &&
        spec.source === source &&
        Array.isArray(rates)
      ) {
        for (const rate of rates) out.push(new Decimal(rate));
      }
    }
  }

  return out;
}

function rateMatches(
  rate: string,
  params: SourceParams | undefined,
  claimed: Decimal[],
): boolean {
  const wanted = params?.rates;

  if (wanted === undefined || wanted === 'all') return true;
  if (wanted === 'other') return !claimed.some((c) => c.eq(rate));

  return wanted.some((r) => new Decimal(r).eq(rate));
}

/* ------------------------------------------------------------------ */
/* the facts, aggregated once                                           */
/* ------------------------------------------------------------------ */

type SalesMode = 'documents' | 'implied' | 'unknown_split' | 'unavailable';

interface Aggregates {
  salesMode: SalesMode;
  /* standard-rated sales by rate (documents, or the implied single rate) */
  salesRows: RateRow[];
  salesImpliedRate: string | null;
  salesClass: Record<
    'zero_rated' | 'export' | 'non_taxable' | 'exempt',
    Decimal
  >;
  salesUnknown: { value: Decimal; tax: Decimal; lines: number };
  salesTaxOnNonTaxable: Decimal;
}

function groupByRate(
  rows: { rate: string; value: Decimal; tax: Decimal }[],
): RateRow[] {
  const map = new Map<
    string,
    { rate: Decimal; value: Decimal; tax: Decimal }
  >();

  for (const row of rows) {
    const key = new Decimal(row.rate).toFixed(DP);
    const found = map.get(key) ?? {
      rate: new Decimal(row.rate),
      value: Z,
      tax: Z,
    };

    found.value = found.value.plus(row.value);
    found.tax = found.tax.plus(row.tax);
    map.set(key, found);
  }

  return [...map.entries()]
    .sort((a, b) => new Decimal(b[0]).comparedTo(a[0]))
    .map(([rate, v]) => ({ rate, value: fmt(v.value), tax: fmt(v.tax) }));
}

function aggregate(facts: ReturnFacts): Aggregates {
  const sales = facts.sales;
  const glNet = new Decimal(sales.gl_net_sales);
  const glTax = new Decimal(sales.gl_output_tax);
  const classes = { zero_rated: Z, export: Z, non_taxable: Z, exempt: Z };
  let unknown = { value: Z, tax: Z, lines: 0 };
  let taxOnNonTaxable = Z;
  let mode: SalesMode = 'unavailable';
  let rows: RateRow[] = [];
  let implied: string | null = null;

  if (sales.available) {
    if (sales.documents > 0 || (glNet.isZero() && glTax.isZero())) {
      mode = 'documents';

      const standard: { rate: string; value: Decimal; tax: Decimal }[] = [];

      for (const line of sales.lines) {
        if (line.report_class === 'standard') {
          standard.push({
            rate: line.rate,
            value: new Decimal(line.base),
            tax: new Decimal(line.tax),
          });
        } else if (line.report_class === 'unknown') {
          unknown = {
            value: unknown.value.plus(line.net),
            tax: unknown.tax.plus(line.tax),
            lines: unknown.lines + 1,
          };
        } else {
          classes[line.report_class] = classes[line.report_class].plus(
            line.net,
          );
          taxOnNonTaxable = taxOnNonTaxable.plus(line.tax);
        }
      }

      rows = groupByRate(standard);
    } else {
      /* the ledger found no document but the books have sales: imply the single configured rate */
      const hit = glNet.isZero()
        ? undefined
        : facts.configured_rates.find((rate) =>
            glNet
              .times(rate)
              .dividedBy(100)
              .minus(glTax)
              .abs()
              .lte(Decimal.max(0.01, glTax.abs().times(0.001))),
          );

      if (hit === undefined) {
        mode = 'unknown_split';
      } else {
        mode = 'implied';
        implied = String(hit);
        rows = [
          {
            rate: new Decimal(hit).toFixed(DP),
            value: fmt(glNet),
            tax: fmt(glTax),
          },
        ];
      }
    }
  }

  return {
    salesMode: mode,
    salesRows: rows,
    salesImpliedRate: implied,
    salesClass: classes,
    salesUnknown: unknown,
    salesTaxOnNonTaxable: taxOnNonTaxable,
  };
}

/* ------------------------------------------------------------------ */
/* the engine                                                           */
/* ------------------------------------------------------------------ */

interface Node {
  box: BoxDef;
  col: Column;
  spec: CellSpec;
}

const nodeId = (key: string, col: Column): string => `${col}:${key}`;

export function evaluateReturn(
  def: TemplateDef,
  facts: ReturnFacts,
  manual: ManualInputs,
): EngineResult {
  const warnings: Warning[] = [];
  const missing = new Set<string>();
  const agg = aggregate(facts);
  const claimedBySource = new Map<DataSourceCode, Decimal[]>(
    RATE_SOURCES.map((source) => [source, explicitRates(def, source)]),
  );
  const usedSources = new Set<DataSourceCode>();
  let blocked = false;
  const cache = new Map<string, Cell>();
  const rateRowsOf = new Map<string, RateRow[]>();
  const requiredOf = new Map<string, string>();
  const nodes = new Map<string, Node>();

  for (const box of def.boxes) {
    for (const col of ['value', 'tax'] as const) {
      const spec = box[col];

      if (spec) nodes.set(nodeId(box.key, col), { box, col, spec });

      if (spec && spec.kind === 'data' && spec.source)
        usedSources.add(spec.source);
    }
  }

  /* ---- manual groups: one typed figure switches the whole group to typed figures ---- */
  const groupTyped = new Set<string>();

  for (const box of def.boxes) {
    if (box.manual_group && manual[box.key] !== undefined)
      groupTyped.add(box.manual_group);
  }

  const typed = (box: BoxDef, col: Column): string | null => {
    const raw = manual[box.key]?.[col];

    return raw === undefined || raw === '' ? null : raw;
  };

  /* ---- data sources ---- */
  const sourceFig = (
    source: DataSourceCode,
    params: SourceParams | undefined,
  ): Fig | null => {
    const claimed = claimedBySource.get(source) ?? [];

    switch (source) {
      case 'sales.taxable': {
        if (
          agg.salesMode === 'unavailable' ||
          agg.salesMode === 'unknown_split'
        )
          return null;

        const rows = agg.salesRows.filter((r) =>
          rateMatches(r.rate, params, claimed),
        );

        return {
          value: sum(rows.map((r) => new Decimal(r.value))),
          tax: sum(rows.map((r) => new Decimal(r.tax))),
          source: agg.salesMode === 'documents' ? 'documents' : 'ledger',
          rates: rows,
        };
      }
      case 'sales.zero_rated':
      case 'sales.export':
      case 'sales.non_taxable':
      case 'sales.exempt': {
        if (agg.salesMode !== 'documents') return null;

        const cls = source.slice(
          'sales.'.length,
        ) as keyof Aggregates['salesClass'];

        return { value: agg.salesClass[cls], tax: null, source: 'documents' };
      }
      case 'purchases.taxable': {
        const rows = eligible(facts).filter(
          (p) =>
            p.treatment === 'standard' &&
            rateMatches(p.tax_rate, params, claimed) &&
            (params?.target === undefined || p.target === params.target),
        );

        return {
          value: sum(rows.map((p) => new Decimal(p.net_amount))),
          tax: sum(rows.map((p) => new Decimal(p.tax_amount))),
          source: 'documents',
          rates: groupByRate(
            rows.map((p) => ({
              rate: p.tax_rate,
              value: new Decimal(p.net_amount),
              tax: new Decimal(p.tax_amount),
            })),
          ),
        };
      }
      case 'purchases.zero_rated':
        return {
          value: sum(
            eligible(facts)
              .filter((p) => p.treatment === 'zero_rated')
              .map((p) => new Decimal(p.net_amount)),
          ),
          tax: null,
          source: 'documents',
        };
      case 'purchases.exempt':
        return {
          value: sum(
            eligible(facts)
              .filter((p) => p.treatment === 'exempt')
              .map((p) => new Decimal(p.net_amount)),
          ),
          tax: null,
          source: 'documents',
        };
      case 'purchases.exempt_and_imports':
        return {
          value: sum(
            eligible(facts)
              .filter((p) => p.treatment === 'exempt')
              .map((p) => new Decimal(p.net_amount)),
          ).plus(
            sum(
              importLines(facts, 'import')
                .filter((l) => l.treatment === 'exempt')
                .map((l) => new Decimal(l.value)),
            ),
          ),
          tax: null,
          source: 'documents',
        };
      case 'imports.taxable': {
        const rows = countedCustoms(facts, 'import').filter(
          (l) =>
            l.treatment === 'standard' &&
            !l.deferred &&
            rateMatches(l.tax_rate, params, claimed),
        );

        return {
          value: sum(rows.map((l) => new Decimal(l.value))),
          tax: sum(rows.map((l) => new Decimal(l.tax))),
          source: 'documents',
          rates: groupByRate(
            rows.map((l) => ({
              rate: l.tax_rate,
              value: new Decimal(l.value),
              tax: new Decimal(l.tax),
            })),
          ),
        };
      }
      case 'imports.services': {
        const rows = countedCustoms(facts, 'imported_service').filter(
          (l) =>
            l.treatment === 'standard' &&
            rateMatches(l.tax_rate, params, claimed),
        );

        return {
          value: sum(rows.map((l) => new Decimal(l.value))),
          tax: sum(rows.map((l) => new Decimal(l.tax))),
          source: 'documents',
        };
      }
      case 'imports.zero_rated':
        return {
          value: sum(
            importLines(facts, 'import')
              .filter((l) => l.treatment === 'zero_rated' && !l.deferred)
              .map((l) => new Decimal(l.value)),
          ),
          tax: null,
          source: 'documents',
        };
      case 'imports.deferred':
        return {
          value: sum(
            importLines(facts, 'import')
              .filter((l) => l.deferred)
              .map((l) => new Decimal(l.value)),
          ),
          tax: null,
          source: 'documents',
        };
      case 'imports.exempt':
        return {
          value: sum(
            importLines(facts, 'import')
              .filter((l) => l.treatment === 'exempt')
              .map((l) => new Decimal(l.value)),
          ),
          tax: null,
          source: 'documents',
        };
      case 'special.purchases':
        return specialFig(
          facts,
          (l) => l.origin === 'purchase' && l.treatment === 'standard',
          true,
        );
      case 'special.imports':
        return specialFig(
          facts,
          (l) => l.origin === 'import' && l.treatment === 'standard',
          true,
        );
      case 'special.exempt_purchases_and_imports':
        return specialFig(
          facts,
          (l) => l.origin !== 'sale' && l.treatment === 'exempt',
          false,
        );
      case 'special.sales':
        return specialFig(
          facts,
          (l) => l.origin === 'sale' && l.report_class === 'standard',
          false,
        );
      case 'special.sales_zero_rated':
        return specialFig(
          facts,
          (l) => l.origin === 'sale' && l.report_class === 'zero_rated',
          false,
        );
      case 'special.exports':
        return specialFig(
          facts,
          (l) => l.origin === 'sale' && l.report_class === 'export',
          false,
        );
      case 'special.sales_exempt':
        return specialFig(
          facts,
          (l) => l.origin === 'sale' && l.report_class === 'exempt',
          false,
        );
      case 'adjustments.registrant':
        return {
          value: null,
          tax: new Decimal(facts.adjustments.registrant),
          source: 'documents',
        };
      case 'adjustments.department':
        return {
          value: null,
          tax: new Decimal(facts.adjustments.department),
          source: 'documents',
        };
      case 'gl.net_sales':
        return {
          value: new Decimal(facts.gl.net_sales),
          tax: null,
          source: 'ledger',
        };
      case 'gl.output_tax':
        return {
          value: null,
          tax: new Decimal(facts.gl.output_tax),
          source: 'ledger',
        };
      default:
        return {
          value: null,
          tax: new Decimal(facts.gl.input_tax),
          source: 'ledger',
        };
    }
  };

  const failed = (key: string, spec: CellSpec): Cell => {
    missing.add(key);
    requiredOf.set(
      key,
      spec.required_source ??
        (spec.source
          ? `Data source ${spec.source} has no figures; type the figure`
          : 'Type the figure'),
    );

    return { amount: null, source: 'needs_input' };
  };

  const asNumber = (raw: string, key: string): Decimal => {
    try {
      return new Decimal(raw);
    } catch {
      throw new ExpressionError(
        'INVALID_AMOUNT',
        `Box ${key}: "${raw}" is not a number.`,
      );
    }
  };

  const parsedCache = new Map<string, ExprNode>();
  const parsed = (expr: string): ExprNode => {
    const found = parsedCache.get(expr);

    if (found) return found;

    const node = parseExpression(expr);

    parsedCache.set(expr, node);

    return node;
  };

  const ctx = {
    value: (key: string): Decimal => cellOf(key, 'value').amount ?? Z,
    tax: (key: string): Decimal => cellOf(key, 'tax').amount ?? Z,
  };

  const stack = new Set<string>();

  function cellOf(key: string, col: Column): Cell {
    const id = nodeId(key, col);
    const hit = cache.get(id);

    if (hit) return hit;

    const node = nodes.get(id);

    if (!node) return { amount: null, source: 'defaulted' };

    if (stack.has(id)) {
      throw new ExpressionError(
        'CIRCULAR_REFERENCE',
        `Circular reference at box ${key}.`,
      );
    }

    stack.add(id);

    const cell = resolve(node);

    stack.delete(id);
    cache.set(id, cell);

    return cell;
  }

  function resolve(node: Node): Cell {
    const { box, col, spec } = node;
    const typedRaw = typed(box, col);
    const inGroup =
      box.manual_group !== null && groupTyped.has(box.manual_group);

    if (inGroup) {
      return {
        amount: typedRaw === null ? Z : asNumber(typedRaw, box.key),
        source: 'manual',
      };
    }

    const overridable =
      spec.allow_override ?? (spec.kind === 'data' || spec.kind === 'prior');

    if (typedRaw !== null && (spec.kind === 'manual' || overridable)) {
      return { amount: asNumber(typedRaw, box.key), source: 'manual' };
    }

    switch (spec.kind) {
      case 'constant':
        return {
          amount: new Decimal(spec.constant ?? '0'),
          source: 'defaulted',
        };
      case 'manual':
        return spec.default !== undefined
          ? { amount: new Decimal(spec.default), source: 'defaulted' }
          : failed(box.key, spec);
      case 'formula': {
        try {
          return {
            amount: evaluate(parsed(spec.expr ?? '0'), ctx),
            source: 'formula',
          };
        } catch (error) {
          if (
            error instanceof ExpressionError &&
            error.code === 'DIVISION_BY_ZERO'
          ) {
            return { amount: Z, source: 'formula' };
          }

          throw error;
        }
      }
      case 'prior': {
        const prior =
          facts.prior?.boxes[spec.prior_box ?? box.key]?.[
            spec.prior_col ?? col
          ];

        if (prior !== undefined && prior !== null) {
          return { amount: new Decimal(prior), source: 'prior_return' };
        }

        if (facts.prior === null) {
          if (spec.prior_fallback === 'gl_opening_credit') {
            const credit = Decimal.max(
              new Decimal(facts.gl.opening_balance).negated(),
              0,
            );

            warnings.push({
              code: 'CARRY_FROM_LEDGER_OPENING',
              message:
                'There is no approved return before this period; the credit brought forward is the credit balance of the VAT accounts before the period. Compare it with the last filed return.',
              details: {
                box: box.key,
                opening_balance: facts.gl.opening_balance,
              },
            });

            return { amount: credit, source: 'ledger' };
          }

          if (spec.prior_fallback === 'zero') {
            warnings.push({
              code: 'CARRY_DEFAULTED_FIRST_RETURN',
              message:
                'There is no approved return before this period; the balance brought forward is 0. Type the balance of the last filed return if there was one.',
              details: { box: box.key },
            });

            return { amount: Z, source: 'defaulted' };
          }
        }

        return spec.default !== undefined
          ? { amount: new Decimal(spec.default), source: 'defaulted' }
          : failed(box.key, spec);
      }
      default: {
        const fig = spec.source ? sourceFig(spec.source, spec.params) : null;
        const amount = fig ? fig[col] : null;

        if (fig === null || amount === null) {
          return spec.default !== undefined
            ? { amount: new Decimal(spec.default), source: 'defaulted' }
            : failed(box.key, spec);
        }

        if (fig.rates && fig.rates.length > 0 && !rateRowsOf.has(box.key))
          rateRowsOf.set(box.key, fig.rates);

        return { amount, source: fig.source };
      }
    }
  }

  /* ---- evaluate every cell ---- */
  const figure = (cell: Cell): BoxFigure => ({
    amount: cell.amount ? fmt(cell.amount) : null,
    source: cell.source,
  });

  const boxes: EngineBox[] = [...def.boxes]
    .sort((a, b) => a.sort_order - b.sort_order)
    .map((box) => {
      const out: EngineBox = {
        key: box.key,
        label: box.label_en,
        label_ar: box.label_ar,
        label_en: box.label_en,
        official_no: box.official_no,
        verification: box.verification,
        section: box.section,
      };

      if (box.memo) out.memo = true;

      if (box.value) out.value = figure(cellOf(box.key, 'value'));
      if (box.tax) out.tax = figure(cellOf(box.key, 'tax'));

      const required = requiredOf.get(box.key);

      if (required) out.required_source = required;

      const rates = rateRowsOf.get(box.key);

      if (
        rates &&
        box.value?.kind === 'data' &&
        box.value.source === 'sales.taxable'
      )
        out.rates = rates;

      return out;
    });

  /* ---- warnings from the facts (only for the sources the template uses) ---- */
  const usesPrefix = (prefix: string): boolean =>
    [...usedSources].some((s) => s.startsWith(prefix));

  if (usesPrefix('sales.'))
    blocked =
      salesWarnings(def, facts, agg, claimedBySource, warnings) || blocked;
  if (usesPrefix('purchases.'))
    blocked = purchaseWarnings(facts, warnings) || blocked;
  if (usesPrefix('imports.') || usesPrefix('purchases.exempt_and_imports')) {
    blocked = customsWarnings(facts, warnings) || blocked;
  }
  if (usesPrefix('special.'))
    blocked = specialWarnings(facts, warnings) || blocked;

  if (
    !facts.gl.vat_accounts_mapped &&
    (usesPrefix('gl.') || usesPrefix('sales.') || usesPrefix('purchases.'))
  ) {
    blocked = true;
    warnings.push({
      code: 'VAT_ACCOUNTS_NOT_MAPPED',
      message: 'The book has no output / input VAT account mapped.',
    });
  }

  /* ---- checks of the template ---- */
  for (const check of def.checks) {
    let violated = false;

    try {
      violated = !evaluate(parsed(check.expr), ctx).isZero();
    } catch {
      violated = false;
    }

    if (violated) {
      warnings.push({
        code: check.code,
        message: check.message_en,
        details: { message_ar: check.message_ar },
      });

      if (check.blocking) blocked = true;
    }
  }

  let net = Z;

  try {
    net = evaluate(parsed(def.net_payable_expr), ctx);
  } catch {
    net = Z;
  }

  return {
    form_code: def.code,
    template: {
      code: def.code,
      version: def.version,
      id: def.id,
      official_form_code: def.official_form_code,
    },
    boxes,
    net_payable: fmt(net),
    complete: missing.size === 0 && !blocked,
    warnings,
    missing: [...missing],
  };
}

/* ------------------------------------------------------------------ */
/* fact helpers                                                         */
/* ------------------------------------------------------------------ */

function eligible(facts: ReturnFacts): ReturnFacts['purchases'] {
  return facts.purchases.filter((p) => p.review_status === 'eligible');
}

function importLines(
  facts: ReturnFacts,
  type: CustomsLineFact['declaration_type'],
): CustomsLineFact[] {
  return facts.customs.filter((l) => l.declaration_type === type);
}

/* customs lines that carry tax count once the accountant approved the declaration; untaxed lines always count */
function countedCustoms(
  facts: ReturnFacts,
  type: CustomsLineFact['declaration_type'],
): CustomsLineFact[] {
  return importLines(facts, type).filter(
    (l) => l.review_status === 'eligible' || new Decimal(l.tax).isZero(),
  );
}

function specialFig(
  facts: ReturnFacts,
  pick: (line: SpecialLineFact) => boolean,
  deduction: boolean,
): Fig {
  const rows = facts.special.filter(
    (l) =>
      pick(l) &&
      (!deduction ||
        l.review_status === 'eligible' ||
        l.review_status === 'n/a' ||
        new Decimal(l.tax).isZero()),
  );

  return {
    value: sum(rows.map((l) => new Decimal(l.value))),
    tax: sum(rows.map((l) => new Decimal(l.tax))),
    source: 'documents',
  };
}

/* ------------------------------------------------------------------ */
/* warnings                                                             */
/* ------------------------------------------------------------------ */

function salesWarnings(
  def: TemplateDef,
  facts: ReturnFacts,
  agg: Aggregates,
  claimedBySource: Map<DataSourceCode, Decimal[]>,
  out: Warning[],
): boolean {
  let blocked = false;
  const led = facts.sales.ledger;

  if (led) {
    out.push({
      code: 'OUTPUT_VAT_RECONCILIATION',
      message:
        'Output tax of the sales documents against the output VAT accounts of the general ledger (the difference is the bills’ rounding plus entries that belong to no sales document).',
      details: {
        ledger_report_tax: led.report_tax,
        gl_output_vat: led.gl_output_vat,
        difference: led.difference,
        documents_rounding: led.documents_rounding,
        other_gl_movements: led.other_gl_movements,
        status: led.reconciliation_status,
      },
    });
  }

  if (agg.salesMode === 'implied') {
    out.push({
      code: 'SALES_RATE_IMPLIED',
      message: `All sales are shown at ${agg.salesImpliedRate ?? ''}% because the output tax equals that rate of the net sales.`,
    });
    out.push({
      code: 'OUTPUT_LEDGER_EMPTY',
      message:
        'The general ledger has sales / output tax but the output tax ledger found no sales document in the period; the split by rate is implied from the ledger totals.',
    });
  }

  if (agg.salesMode === 'unknown_split') {
    blocked = true;
    out.push({
      code: 'SALES_RATE_SPLIT_UNKNOWN',
      message:
        'The output tax is not a single configured rate of the sales and no sales document was found; enter the sales boxes by hand.',
      details: {
        net_sales: facts.sales.gl_net_sales,
        output_tax: facts.sales.gl_output_tax,
        configured_rates: facts.configured_rates,
      },
    });
  }

  if (agg.salesMode !== 'documents') return blocked;

  if (led && led.reconciliation_status === 'differences') {
    out.push({
      code: 'OUTPUT_TAX_LEDGER_DIFFERS_FROM_GL',
      message:
        'The output tax of the documents does not agree with the general ledger beyond rounding; review the entries on the output VAT accounts before approving.',
      details: {
        other_gl_movements: led.other_gl_movements,
        difference: led.difference,
      },
    });
  }

  if (agg.salesUnknown.lines > 0) {
    blocked = true;
    out.push({
      code: 'SALES_LINES_WITHOUT_TAX_GROUP',
      message:
        'Sales lines without a known tax group cannot be classified and are left out of the boxes.',
      details: {
        value: fmt(agg.salesUnknown.value),
        tax: fmt(agg.salesUnknown.tax),
        lines: agg.salesUnknown.lines,
      },
    });
  }

  if (!agg.salesTaxOnNonTaxable.isZero()) {
    out.push({
      code: 'SALES_TAX_ON_NON_TAXABLE_LINES',
      message:
        'Tax was charged on lines of an exempt, zero-rated, export or non-taxable group; it is not in any box.',
      details: { tax: fmt(agg.salesTaxOnNonTaxable) },
    });
  }

  const unconfigured = agg.salesRows.filter(
    (row) =>
      !facts.configured_rates.some((rate) => new Decimal(rate).eq(row.rate)),
  );

  if (unconfigured.length > 0) {
    out.push({
      code: 'SALES_RATE_NOT_CONFIGURED',
      message:
        'Some sales carry a tax rate that is not a configured standard rate of the owner’s tax setup at the end of the period (a rate that has since changed, or a document edited outside the setup).',
      details: {
        rates: unconfigured.map((row) => row.rate),
        configured_rates: facts.configured_rates,
      },
    });
  }

  const claimed = claimedBySource.get('sales.taxable') ?? [];
  const hasOtherBox = def.boxes.some(
    (b) =>
      b.value?.kind === 'data' &&
      b.value.source === 'sales.taxable' &&
      b.value.params?.rates === 'other',
  );
  const other = agg.salesRows.filter(
    (row) => !claimed.some((c) => c.eq(row.rate)),
  );

  if (hasOtherBox && other.length > 0) {
    out.push({
      code: 'SALES_OTHER_RATES_IN_COLUMN_X',
      message:
        'Rates other than the columns of the form are shown in the “other rates” column; the box lists each rate.',
      details: { rates: other },
    });
  }

  const exportClassed = facts.sales.lines.some(
    (l) => l.report_class === 'export',
  );

  if (agg.salesClass.zero_rated.gt(0) && !exportClassed) {
    out.push({
      code: 'ZERO_RATED_MAY_INCLUDE_EXPORTS',
      message:
        'The zero-rated box holds every zero-rated sale. If some of them are exports, class their tax group as export (tax group return classes) so that they move to the exports box.',
      details: { zero_rated: fmt(agg.salesClass.zero_rated) },
    });
  }

  return blocked;
}

function purchaseWarnings(facts: ReturnFacts, out: Warning[]): boolean {
  let blocked = false;
  const unreviewed = facts.purchases.filter(
    (p) => p.review_status === 'unreviewed',
  );
  const notEligible = facts.purchases.filter(
    (p) => p.review_status === 'not_eligible',
  );
  const unknown = facts.purchases.filter(
    (p) => p.review_status === 'eligible' && p.treatment === 'unknown',
  );

  if (unreviewed.length > 0) {
    blocked = true;
    out.push({
      code: 'PURCHASE_DOCUMENTS_NOT_REVIEWED',
      message:
        'Input tax is deducted only after the accountant confirms the document is eligible; these documents are excluded until then.',
      details: {
        lines: unreviewed.length,
        documents: new Set(unreviewed.map((p) => p.document_id)).size,
        tax: fmt(sum(unreviewed.map((p) => new Decimal(p.tax_amount)))),
      },
    });
  }

  if (notEligible.length > 0) {
    out.push({
      code: 'PURCHASE_DOCUMENTS_NOT_ELIGIBLE',
      message:
        'Documents marked not eligible are excluded (their tax is an expense).',
      details: {
        documents: new Set(notEligible.map((p) => p.document_id)).size,
        tax: fmt(sum(notEligible.map((p) => new Decimal(p.tax_amount)))),
      },
    });
  }

  if (unknown.length > 0) {
    blocked = true;
    out.push({
      code: 'PURCHASE_LINES_WITHOUT_TAX_GROUP',
      message: 'Eligible lines without a known tax group cannot be classified.',
      details: { lines: unknown.length },
    });
  }

  const eligibleTax = sum(
    facts.purchases
      .filter((p) => p.review_status === 'eligible')
      .map((p) => new Decimal(p.tax_amount)),
  ).plus(
    sum(
      facts.customs
        .filter((l) => l.review_status === 'eligible' && !l.deferred)
        .map((l) => new Decimal(l.tax)),
    ),
  );

  out.push({
    code: 'INPUT_VAT_RECONCILIATION',
    message:
      'Ledger input VAT against the tax of the eligible documents (the difference is tax not yet reviewed, not eligible, or posted outside the documents).',
    details: {
      ledger_input_vat: facts.gl.input_tax,
      eligible_documents_tax: fmt(eligibleTax),
      difference: fmt(new Decimal(facts.gl.input_tax).minus(eligibleTax)),
    },
  });

  return blocked;
}

function customsWarnings(facts: ReturnFacts, out: Warning[]): boolean {
  let blocked = false;
  const taxed = facts.customs.filter((l) => !new Decimal(l.tax).isZero());
  const unreviewed = taxed.filter((l) => l.review_status === 'unreviewed');
  const notEligible = taxed.filter((l) => l.review_status === 'not_eligible');

  if (unreviewed.length > 0) {
    blocked = true;
    out.push({
      code: 'CUSTOMS_DOCUMENTS_NOT_REVIEWED',
      message:
        'Tax paid at customs is deducted only after the accountant confirms the declaration is eligible; these declarations are excluded until then.',
      details: {
        declarations: new Set(unreviewed.map((l) => l.declaration_id)).size,
        tax: fmt(sum(unreviewed.map((l) => new Decimal(l.tax)))),
      },
    });
  }

  if (notEligible.length > 0) {
    out.push({
      code: 'CUSTOMS_DOCUMENTS_NOT_ELIGIBLE',
      message: 'Customs declarations marked not eligible are excluded.',
      details: {
        declarations: new Set(notEligible.map((l) => l.declaration_id)).size,
        tax: fmt(sum(notEligible.map((l) => new Decimal(l.tax)))),
      },
    });
  }

  const deferred = facts.customs.filter(
    (l) => l.deferred && l.declaration_type === 'import',
  );

  if (deferred.length > 0) {
    out.push({
      code: 'IMPORTS_TAX_DEFERRED_NOT_DEDUCTED',
      message:
        'Imports whose tax payment is deferred appear only in the deferred box; their tax is not deducted until it is paid.',
      details: {
        declarations: new Set(deferred.map((l) => l.declaration_id)).size,
      },
    });
  }

  const exports = importLines(facts, 'export');

  if (exports.length > 0) {
    out.push({
      code: 'EXPORT_CUSTOMS_DECLARATIONS',
      message:
        'Export customs declarations are evidence for the exports box and for a refund request; the exports box itself is taken from the sales documents so nothing is counted twice.',
      details: {
        declarations: new Set(exports.map((l) => l.declaration_id)).size,
        value: fmt(sum(exports.map((l) => new Decimal(l.value)))),
      },
    });
  }

  return blocked;
}

function specialWarnings(facts: ReturnFacts, out: Warning[]): boolean {
  let blocked = false;
  const unreviewed = facts.special.filter(
    (l) => l.review_status === 'unreviewed' && !new Decimal(l.tax).isZero(),
  );

  if (unreviewed.length > 0) {
    blocked = true;
    out.push({
      code: 'SPECIAL_TAX_DOCUMENTS_NOT_REVIEWED',
      message:
        'Special tax on purchases is deducted only after the accountant confirms the document is eligible.',
      details: {
        lines: unreviewed.length,
        tax: fmt(sum(unreviewed.map((l) => new Decimal(l.tax)))),
      },
    });
  }

  const estimated = facts.special.filter((l) => l.tax_estimated);

  if (estimated.length > 0) {
    out.push({
      code: 'SPECIAL_TAX_ESTIMATED_FROM_RATES',
      message:
        'The special tax of these lines is the rate of the special-tax group applied to the value (or quantity); no document states it. Compare with the supplier invoices.',
      details: { lines: estimated.length },
    });
  }

  return blocked;
}

/* the box keys a template reads or defines, for the validator */
export function templateRefs(def: TemplateDef): {
  value: string[];
  tax: string[];
} {
  const value = new Set<string>();
  const tax = new Set<string>();
  const exprs: string[] = [
    def.net_payable_expr,
    ...def.checks.map((c) => c.expr),
  ];

  for (const box of def.boxes) {
    for (const spec of [box.value, box.tax]) {
      if (spec && spec.kind === 'formula' && spec.expr) exprs.push(spec.expr);
    }
  }

  for (const expr of exprs) {
    try {
      const refs = collectRefs(parseExpression(expr));

      refs.value.forEach((k) => value.add(k));
      refs.tax.forEach((k) => tax.add(k));
    } catch {
      /* reported by the validator */
    }
  }

  return { value: [...value], tax: [...tax] };
}
