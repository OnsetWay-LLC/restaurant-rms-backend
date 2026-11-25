import Decimal from 'decimal.js';

import type {
  BoxFigure,
  BoxSource,
  CalculatedReturn,
  CalculatorInput,
  ManualInputs,
  OutputLedgerFigures,
  PurchaseDocLine,
  ReturnBox,
  Warning,
} from './tax-return.types';

const DP = 4;

/*
 * The rate columns of the Jordanian general-sales-tax return (form
 * CED:PR15.F12): 16 · 10 · 4 · other. The BUCKET only decides which
 * column a figure is shown in; the rates themselves belong to the
 * owner's tax setup, never to this file.
 */
const RATE_BUCKETS = ['16', '10', '4', 'x'] as const;
type RateBucket = (typeof RATE_BUCKETS)[number];

const bucketOf = (rate: Decimal.Value): RateBucket => {
  const value = new Decimal(rate);

  if (value.eq(16)) return '16';
  if (value.eq(10)) return '10';
  if (value.eq(4)) return '4';

  return 'x';
};

const Z = new Decimal(0);
const fmt = (value: Decimal): string => value.toFixed(DP);
const sum = (values: Decimal[]): Decimal =>
  values.reduce((total, value) => total.plus(value), Z);

interface Cell {
  amount: Decimal | null;
  source: BoxSource;
}

const figure = (cell: Cell): BoxFigure => ({
  amount: cell.amount ? fmt(cell.amount) : null,
  source: cell.source,
});

/*
 * Boxes of the two forms, by key (the order is the order of the form).
 * Box numbers follow the sample returns supplied by the team lead,
 * which agree with the official form's structure and formulas; the
 * numbering of boxes 7–11 and 19 must be compared with the portal
 * before a return is filed.
 */
export function calculateReturn(input: CalculatorInput): CalculatedReturn {
  return input.form === 'JO_GST'
    ? calculateGst(input)
    : calculateSpecial(input);
}

/* --------------------------- JO_GST ------------------------------- */

/*
 * Warnings of the output tax ledger: the reconciliation with the
 * general ledger, lines that cannot be classified, rates outside the
 * owner's setup. Pure, so the rules are unit-tested.
 */
export function outputLedgerWarnings(
  led: OutputLedgerFigures,
  ledgerAvailable: boolean,
  glNetSales: Decimal,
  glOutputTax: Decimal,
  configuredRates: number[],
): Warning[] {
  const out: Warning[] = [];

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

  if (!ledgerAvailable) {
    if (!glNetSales.isZero() || !glOutputTax.isZero()) {
      out.push({
        code: 'OUTPUT_LEDGER_EMPTY',
        message:
          'The general ledger has sales / output tax but the output tax ledger found no sales document in the period; the split by rate is implied from the ledger totals.',
      });
    }

    return out;
  }

  if (led.reconciliation_status === 'differences') {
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

  if (led.unknown.lines > 0) {
    out.push({
      code: 'SALES_LINES_WITHOUT_TAX_GROUP',
      message:
        'Sales lines without a known tax group cannot be classified and are left out of the boxes.',
      details: led.unknown,
    });
  }

  if (!new Decimal(led.tax_on_non_taxable).isZero()) {
    out.push({
      code: 'SALES_TAX_ON_NON_TAXABLE_LINES',
      message:
        'Tax was charged on lines of an exempt or zero-rated group; it is not in any box.',
      details: { tax: led.tax_on_non_taxable },
    });
  }

  const unconfigured = led.by_rate.filter(
    (entry) =>
      !configuredRates.some((rate) => new Decimal(rate).eq(entry.rate)),
  );

  if (unconfigured.length > 0) {
    out.push({
      code: 'SALES_RATE_NOT_CONFIGURED',
      message:
        'Some sales carry a tax rate that is not a configured standard rate of the owner’s tax setup at the end of the period (a rate that has since changed, or a document edited outside the setup).',
      details: {
        rates: unconfigured.map((entry) => entry.rate),
        configured_rates: configuredRates,
      },
    });
  }

  const other = led.by_rate.filter((entry) => bucketOf(entry.rate) === 'x');

  if (other.length > 0) {
    out.push({
      code: 'SALES_OTHER_RATES_IN_COLUMN_X',
      message:
        'Rates other than 16 / 10 / 4 are shown in the “other rates” column; the box lists each rate.',
      details: { rates: other },
    });
  }

  if (new Decimal(led.zero_rated).gt(0)) {
    out.push({
      code: 'ZERO_RATED_MAY_INCLUDE_EXPORTS',
      message:
        'Box 7 holds all zero-rated sales (and sales exempted by decision). Move exports to box 8 by typing both boxes if some of them are exports.',
      details: { zero_rated: led.zero_rated },
    });
  }

  return out;
}

function calculateGst(input: CalculatorInput): CalculatedReturn {
  const warnings: Warning[] = [];
  const manual = input.manual;
  const boxes: ReturnBox[] = [];
  const tax = new Map<string, Decimal>();
  const value = new Map<string, Decimal>();
  let complete = true;

  const missing = (b: ReturnBox, label: string): void => {
    b.required_source = label;
    complete = false;
  };

  const manualCell = (key: string, col: 'value' | 'tax'): Cell | null => {
    const raw = manual[key]?.[col];

    return raw === undefined || raw === null || raw === ''
      ? null
      : { amount: new Decimal(raw), source: 'manual' };
  };

  /* ---------------- sales ---------------- */
  const salesNet = new Decimal(input.sales.net);
  const salesTax = new Decimal(input.sales.tax);
  const manualSplit = ['16', '10', '4', 'x'].some(
    (r) => manual[`6.${r}`] !== undefined,
  );
  const split = new Map<RateBucket, { v: Decimal; t: Decimal }>(
    RATE_BUCKETS.map((r) => [r, { v: Z, t: Z }]),
  );
  let splitSource: BoxSource = 'ledger';
  let splitUnknown = false;
  /* the output tax ledger has the documents of the period: sales by the rate each one carries */
  const led = input.output_ledger;
  const ledgerAvailable = led !== undefined && led.documents > 0;
  const bucketRates = new Map<
    RateBucket,
    { rate: string; value: string; tax: string }[]
  >();

  if (led !== undefined) {
    warnings.push(
      ...outputLedgerWarnings(
        led,
        ledgerAvailable,
        salesNet,
        salesTax,
        input.configured_rates,
      ),
    );

    if (led.unknown.lines > 0) complete = false;
  }

  if (manualSplit) {
    splitSource = 'manual';

    for (const r of RATE_BUCKETS) {
      split.set(r, {
        v: new Decimal(manual[`6.${r}`]?.value ?? 0),
        t: new Decimal(manual[`6.${r}`]?.tax ?? 0),
      });
    }

    const mv = sum([...split.values()].map((s) => s.v));
    const mt = sum([...split.values()].map((s) => s.t));

    if (
      mv.minus(salesNet).abs().gt(0.01) ||
      mt.minus(salesTax).abs().gt(0.01)
    ) {
      warnings.push({
        code: 'SALES_SPLIT_DIFFERS_FROM_LEDGER',
        message:
          'The sales split entered by hand differs from the ledger (sales accounts / output VAT).',
        details: {
          ledger: { value: fmt(salesNet), tax: fmt(salesTax) },
          entered: { value: fmt(mv), tax: fmt(mt) },
        },
      });
    }
  } else if (led !== undefined && ledgerAvailable) {
    splitSource = 'documents';

    for (const entry of led.by_rate) {
      const bucket = bucketOf(entry.rate);
      const current = split.get(bucket) as { v: Decimal; t: Decimal };

      split.set(bucket, {
        v: current.v.plus(entry.value),
        t: current.t.plus(entry.tax),
      });
      bucketRates.set(bucket, [...(bucketRates.get(bucket) ?? []), entry]);
    }

    warnings.push({
      code: 'SALES_BY_RATE_FROM_LEDGER',
      message:
        'Sales boxes by rate come from the output tax ledger (the tax group and rate each sales document carries). Type a figure in 6.16 / 6.10 / 6.4 / 6.x to override.',
      details: { documents: led.documents, rates: led.by_rate },
    });
  } else if (salesNet.isZero() && salesTax.isZero()) {
    /* nothing sold */
  } else {
    /*
     * The ledger has no rate split (the sales invoices that carry the
     * tax group come with the POS). The tax / net ratio is matched to
     * the owner's configured rates; a mix of rates cannot be split.
     */
    const implied = salesNet.isZero()
      ? null
      : salesTax.dividedBy(salesNet).times(100);
    const hit =
      implied === null
        ? undefined
        : input.configured_rates.find((rate) =>
            salesNet
              .times(rate)
              .dividedBy(100)
              .minus(salesTax)
              .abs()
              .lte(Decimal.max(0.01, salesTax.abs().times(0.001))),
          );

    if (hit === undefined) {
      splitUnknown = true;
      warnings.push({
        code: 'SALES_RATE_SPLIT_UNKNOWN',
        message:
          'The output tax is not a single configured rate of the sales; enter the split by rate (boxes 6.16 / 6.10 / 6.4 / 6.x).',
        details: {
          net_sales: fmt(salesNet),
          output_tax: fmt(salesTax),
          configured_rates: input.configured_rates,
        },
      });
    } else {
      split.set(bucketOf(hit), { v: salesNet, t: salesTax });
      splitSource = 'ledger';
      warnings.push({
        code: 'SALES_RATE_IMPLIED',
        message: `All sales are shown at ${hit}% because the output tax equals that rate of the net sales.`,
      });
    }
  }

  for (const r of RATE_BUCKETS) {
    const s = split.get(r) as { v: Decimal; t: Decimal };
    const b: ReturnBox = {
      key: `6.${r}`,
      label: `Local sales taxable at ${r === 'x' ? 'other rates' : `${r}%`}`,
    };

    if (splitUnknown) {
      b.value = { amount: null, source: 'needs_input' };
      b.tax = { amount: null, source: 'needs_input' };
      missing(b, 'Sales invoices by tax rate (POS) or manual split');
    } else {
      b.value = figure({ amount: s.v, source: splitSource });
      b.tax = figure({ amount: s.t, source: splitSource });
      value.set(b.key, s.v);
      tax.set(b.key, s.t);

      const rates = bucketRates.get(r);

      if (rates && splitSource === 'documents') b.rates = rates;
    }

    boxes.push(b);
  }

  const box6v = splitUnknown
    ? salesNet
    : sum(RATE_BUCKETS.map((r) => value.get(`6.${r}`) ?? Z));
  const box6t = splitUnknown
    ? salesTax
    : sum(RATE_BUCKETS.map((r) => tax.get(`6.${r}`) ?? Z));

  value.set('6', box6v);
  tax.set('6', box6t);
  boxes.push({
    key: '6',
    label: 'Total local taxable sales',
    value: figure({ amount: box6v, source: 'formula' }),
    tax: figure({ amount: box6t, source: 'formula' }),
  });

  const manualOnly = (
    key: string,
    label: string,
    col: 'value' | 'tax',
    requiredSource: string,
    auto?: Decimal,
  ): void => {
    const b: ReturnBox = { key, label };
    const cell = manualCell(key, col);

    if (cell) {
      b[col] = figure(cell);
      (col === 'value' ? value : tax).set(key, cell.amount as Decimal);
    } else if (auto !== undefined) {
      /* from the output tax ledger documents; typing a figure overrides it */
      b[col] = figure({ amount: auto, source: 'documents' });
      (col === 'value' ? value : tax).set(key, auto);
    } else {
      b[col] = { amount: null, source: 'needs_input' };
      missing(b, requiredSource);
    }

    boxes.push(b);
  };

  manualOnly(
    '7',
    'Local sales to zero-rated entities / zero-rated goods and services',
    'value',
    'Sales invoices of zero-rated or exempted-by-decision customers',
    led !== undefined && ledgerAvailable
      ? new Decimal(led.zero_rated)
      : undefined,
  );
  manualOnly(
    '8',
    'Exports',
    'value',
    'Export invoices and customs export data',
  );
  manualOnly(
    '9',
    'Non-taxable sales',
    'value',
    'Sales outside the scope of the tax',
  );
  manualOnly(
    '10',
    'Local exempt sales',
    'value',
    'Sales invoices of exempt goods / services',
    led !== undefined && ledgerAvailable ? new Decimal(led.exempt) : undefined,
  );
  manualOnly(
    '11',
    'Non-deductible tax (relating to exempt sales)',
    'tax',
    'The accountant’s apportionment of input tax to exempt sales',
  );

  /* ---------------- purchases ---------------- */
  const eligible = input.purchases.filter(
    (p) => p.review_status === 'eligible',
  );
  const unreviewed = input.purchases.filter(
    (p) => p.review_status === 'unreviewed',
  );
  const notEligible = input.purchases.filter(
    (p) => p.review_status === 'not_eligible',
  );
  const unknown = eligible.filter((p) => p.treatment === 'unknown');

  if (unreviewed.length > 0) {
    complete = false;
    warnings.push({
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
    warnings.push({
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
    complete = false;
    warnings.push({
      code: 'PURCHASE_LINES_WITHOUT_TAX_GROUP',
      message: 'Eligible lines without a known tax group cannot be classified.',
      details: { lines: unknown.length },
    });
  }

  const standard = eligible.filter((p) => p.treatment === 'standard');
  const zero = eligible.filter((p) => p.treatment === 'zero_rated');
  const exempt = eligible.filter((p) => p.treatment === 'exempt');
  const agg = (
    rows: PurchaseDocLine[],
    col: 'net_amount' | 'tax_amount',
  ): Decimal => sum(rows.map((p) => new Decimal(p[col])));

  /* box 1 — carried balance */
  {
    const b: ReturnBox = {
      key: '1',
      label: 'Balance carried from the previous period',
    };
    const cell =
      manualCell('1', 'tax') ??
      (input.prior_carry === null
        ? null
        : {
            amount: new Decimal(input.prior_carry),
            source: 'prior_return',
          });

    if (cell) {
      b.tax = figure(cell);
      tax.set('1', cell.amount as Decimal);
    } else {
      b.tax = { amount: null, source: 'needs_input' };
      missing(b, 'Box 18 of the previous return (enter 0 if there is none)');
    }

    boxes.push(b);
  }

  for (const r of RATE_BUCKETS) {
    const rows = standard.filter((p) => bucketOf(p.tax_rate) === r);
    const b: ReturnBox = {
      key: `2.${r}`,
      label: `Local purchases taxable at ${r === 'x' ? 'other rates' : `${r}%`}`,
      value: figure({ amount: agg(rows, 'net_amount'), source: 'documents' }),
      tax: figure({ amount: agg(rows, 'tax_amount'), source: 'documents' }),
    };

    value.set(b.key, agg(rows, 'net_amount'));
    tax.set(b.key, agg(rows, 'tax_amount'));
    boxes.push(b);
  }

  value.set('2.0', agg(zero, 'net_amount'));
  boxes.push({
    key: '2.0',
    label: 'Local purchases at the zero rate',
    value: figure({ amount: agg(zero, 'net_amount'), source: 'documents' }),
  });

  for (const [key, target, label] of [
    ['2.A', 'asset', 'of which: assets (memo)'],
    ['2.E', 'expense', 'of which: expenses (memo)'],
  ] as const) {
    const rows = standard.filter((p) => p.target === target);

    boxes.push({
      key,
      label,
      memo: true,
      value: figure({ amount: agg(rows, 'net_amount'), source: 'documents' }),
      tax: figure({ amount: agg(rows, 'tax_amount'), source: 'documents' }),
    });
  }

  const box2v = sum(RATE_BUCKETS.map((r) => value.get(`2.${r}`) ?? Z));
  const box2t = sum(RATE_BUCKETS.map((r) => tax.get(`2.${r}`) ?? Z));

  value.set('2', box2v);
  tax.set('2', box2t);
  boxes.push({
    key: '2',
    label: 'Total local purchases',
    value: figure({ amount: box2v, source: 'formula' }),
    tax: figure({ amount: box2t, source: 'formula' }),
  });

  /* imports — customs data, not in the system */
  for (const r of RATE_BUCKETS) {
    const key = `3.${r}`;
    const b: ReturnBox = {
      key,
      label: `Imports taxable at ${r === 'x' ? 'other rates' : `${r}%`}`,
    };
    const v = manualCell(key, 'value');
    const t = manualCell(key, 'tax');

    if (v && t) {
      b.value = figure(v);
      b.tax = figure(t);
      value.set(key, v.amount as Decimal);
      tax.set(key, t.amount as Decimal);
    } else {
      b.value = { amount: null, source: 'needs_input' };
      b.tax = { amount: null, source: 'needs_input' };
      missing(b, 'Customs declarations of the period (enter 0 if no imports)');
    }

    boxes.push(b);
  }

  manualOnly(
    '3.0',
    'Imports at the zero rate',
    'value',
    'Customs declarations',
  );

  {
    const b: ReturnBox = {
      key: '3.S',
      label: 'Imported services subject to the tax',
    };
    const v = manualCell('3.S', 'value');
    const t = manualCell('3.S', 'tax');

    if (v && t) {
      b.value = figure(v);
      b.tax = figure(t);
      value.set('3.S', v.amount as Decimal);
      tax.set('3.S', t.amount as Decimal);
    } else {
      b.value = { amount: null, source: 'needs_input' };
      b.tax = { amount: null, source: 'needs_input' };
      missing(b, 'Contracts / invoices of imported services (enter 0 if none)');
    }

    boxes.push(b);
  }

  const box3v = sum(
    [...RATE_BUCKETS.map((r) => `3.${r}`), '3.S'].map((k) => value.get(k) ?? Z),
  );
  const box3t = sum(
    [...RATE_BUCKETS.map((r) => `3.${r}`), '3.S'].map((k) => tax.get(k) ?? Z),
  );

  value.set('3', box3v);
  tax.set('3', box3t);
  boxes.push({
    key: '3',
    label: 'Total imports',
    value: figure({ amount: box3v, source: 'formula' }),
    tax: figure({ amount: box3t, source: 'formula' }),
  });

  manualOnly(
    '4',
    'Imports with the tax payment deferred',
    'value',
    'Customs decisions deferring the tax',
  );

  {
    const b: ReturnBox = { key: '5', label: 'Exempt purchases and imports' };
    const docs = agg(exempt, 'net_amount');
    const imports = manualCell('5', 'value');

    if (imports) {
      b.value = figure({
        amount: docs.plus(imports.amount as Decimal),
        source: 'manual',
      });
      value.set('5', docs.plus(imports.amount as Decimal));
    } else {
      b.value = { amount: null, source: 'needs_input' };
      missing(
        b,
        `Exempt imports from the customs data (documents give ${fmt(docs)})`,
      );
    }

    boxes.push(b);
  }

  /* ---------------- adjustments ---------------- */
  const defaulted = (key: string, label: string): void => {
    const cell = manualCell(key, 'tax') ?? {
      amount: Z,
      source: 'defaulted' as const,
    };

    tax.set(key, cell.amount as Decimal);
    boxes.push({ key, label, tax: figure(cell) });
  };

  defaulted('12', 'Adjustment movement in favour of the registrant');
  defaulted('13', 'Adjustment movement in favour of the department');

  /* ---------------- totals ---------------- */
  const t = (k: string): Decimal => tax.get(k) ?? Z;
  const net = t('6')
    .plus(t('11'))
    .plus(t('13'))
    .minus(t('1').plus(t('2')).plus(t('3')).plus(t('12')));

  tax.set('14', Decimal.max(net, 0));
  tax.set('15', Decimal.max(net.negated(), 0));
  boxes.push({
    key: '14',
    label: 'Tax payable: (6 + 11 + 13) − (1 + 2 + 3 + 12), when positive',
    tax: figure({ amount: tax.get('14') as Decimal, source: 'formula' }),
  });
  boxes.push({
    key: '15',
    label:
      'Credit in your favour: (6 + 11 + 13) − (1 + 2 + 3 + 12), when negative',
    tax: figure({ amount: tax.get('15') as Decimal, source: 'formula' }),
  });
  defaulted(
    '16',
    'Refund of the tax on exported goods and services (only if requested)',
  );
  defaulted(
    '17',
    'Refund of tax paid more than two months ago (only if requested)',
  );

  const carry = (tax.get('15') as Decimal).minus(t('16').plus(t('17')));

  boxes.push({
    key: '18',
    label: 'Balance carried to the next period = 15 − (16 + 17)',
    tax: figure({ amount: carry, source: 'formula' }),
  });
  tax.set('18', carry);
  defaulted(
    '19',
    'Refund of the tax on inputs of goods produced for export (only if requested)',
  );

  if (carry.lt(0)) {
    complete = false;
    warnings.push({
      code: 'REFUND_EXCEEDS_CREDIT',
      message: 'Refunds requested (16 + 17) exceed the credit in box 15.',
    });
  }

  return {
    form_code: 'JO_GST',
    boxes: order(boxes),
    net_payable: fmt(tax.get('14')!.minus(tax.get('15')!)),
    complete,
    warnings,
    ...(led === undefined ? {} : { output_ledger: led }),
  };
}

/* --------------------------- JO_SPECIAL --------------------------- */

/*
 * The special-tax return (CED:PR15.F22): no part of it comes from the
 * system today (the special-tax goods are excise goods), so every
 * source figure is typed in; the totals are formulas.
 */
function calculateSpecial(input: CalculatorInput): CalculatedReturn {
  const manual: ManualInputs = input.manual;
  const boxes: ReturnBox[] = [];
  const tax = new Map<string, Decimal>();
  let complete = true;

  const cellOf = (key: string, col: 'value' | 'tax'): Decimal | null => {
    const raw = manual[key]?.[col];

    return raw === undefined || raw === '' ? null : new Decimal(raw);
  };

  const add = (
    key: string,
    label: string,
    cols: ('value' | 'tax')[],
    required: string,
    priorCarry?: string | null,
  ): void => {
    const b: ReturnBox = { key, label };

    for (const col of cols) {
      let amount = cellOf(key, col);
      let source: BoxSource = 'manual';

      if (amount === null && priorCarry !== undefined && priorCarry !== null) {
        amount = new Decimal(priorCarry);
        source = 'prior_return';
      }

      if (amount === null) {
        b[col] = { amount: null, source: 'needs_input' };
        b.required_source = required;
        complete = false;
      } else {
        b[col] = figure({ amount, source });

        if (col === 'tax') tax.set(key, amount);
      }
    }

    boxes.push(b);
  };

  add(
    '1',
    'Balance carried from the previous period',
    ['tax'],
    'Box 15 of the previous special-tax return (0 if none)',
    input.prior_carry,
  );
  add(
    '2',
    'Local purchases subject to the special tax',
    ['value', 'tax'],
    'Purchase invoices of special-tax goods',
  );
  add(
    '3',
    'Imports subject to the special tax',
    ['value', 'tax'],
    'Customs declarations',
  );
  add(
    '4',
    'Exempt purchases and imports',
    ['value'],
    'Exempt purchase invoices / customs data',
  );
  add(
    '5',
    'Local sales subject to the special tax',
    ['value', 'tax'],
    'Sales invoices of special-tax goods',
  );
  add(
    '6',
    'Local sales to zero-rated entities / zero-rated goods and services',
    ['value'],
    'Sales invoices',
  );
  add('7', 'Exports', ['value'], 'Export invoices and customs data');
  add(
    '8',
    'Exempt local sales',
    ['value'],
    'Sales invoices with the exemption decision',
  );
  add(
    '9',
    'Non-deductible tax (relating to exempt sales)',
    ['tax'],
    'The accountant’s apportionment',
  );
  add(
    '10',
    'Adjustment movement in favour of the registrant',
    ['tax'],
    'Adjustment records',
  );
  add(
    '11',
    'Adjustment movement in favour of the department',
    ['tax'],
    'Adjustment records',
  );

  const t = (k: string): Decimal => tax.get(k) ?? Z;
  const net = t('5')
    .plus(t('9'))
    .plus(t('11'))
    .minus(t('1').plus(t('2')).plus(t('3')).plus(t('10')));

  boxes.push({
    key: '12',
    label: 'Tax payable: (5 + 9 + 11) − (1 + 2 + 3 + 10), when positive',
    tax: figure({ amount: Decimal.max(net, 0), source: 'formula' }),
  });
  boxes.push({
    key: '13',
    label: 'Credit in your favour, when negative',
    tax: figure({ amount: Decimal.max(net.negated(), 0), source: 'formula' }),
  });

  const refund = cellOf('14', 'tax');

  boxes.push({
    key: '14',
    label: 'Refund of the special tax on exported goods (only if requested)',
    tax: figure({
      amount: refund ?? Z,
      source: refund === null ? 'defaulted' : 'manual',
    }),
  });

  const carry = Decimal.max(net.negated(), 0).minus(refund ?? Z);

  boxes.push({
    key: '15',
    label: 'Balance carried to the next period = 13 − 14',
    tax: figure({ amount: carry, source: 'formula' }),
  });

  return {
    form_code: 'JO_SPECIAL',
    boxes: order(boxes),
    net_payable: fmt(Decimal.max(net, 0).minus(Decimal.max(net.negated(), 0))),
    complete: complete && carry.gte(0),
    warnings: complete
      ? []
      : [
          {
            code: 'SPECIAL_TAX_NEEDS_INPUT',
            message:
              'The special-tax return has no source in the system; every source figure is entered by the accountant.',
          },
        ],
  };
}

/*
 * The form's order and sections: sales · purchases · totals ·
 * adjustments (as on the official return).
 */
const GST_ORDER = [
  '6.16',
  '6.10',
  '6.4',
  '6.x',
  '6',
  '7',
  '8',
  '9',
  '10',
  '11',
  '1',
  '2.16',
  '2.10',
  '2.4',
  '2.x',
  '2.0',
  '2.A',
  '2.E',
  '2',
  '3.16',
  '3.10',
  '3.4',
  '3.x',
  '3.0',
  '3.S',
  '3',
  '4',
  '5',
  '14',
  '15',
  '16',
  '17',
  '18',
  '12',
  '13',
  '19',
];
const SPECIAL_ORDER = [
  '5',
  '6',
  '7',
  '8',
  '9',
  '1',
  '2',
  '3',
  '4',
  '12',
  '13',
  '14',
  '15',
  '10',
  '11',
];

function sectionOf(form: string, key: string): ReturnBox['section'] {
  if (form === 'JO_GST') {
    if (key.startsWith('6') || ['7', '8', '9', '10', '11'].includes(key))
      return 'sales';
    if (['14', '15', '16', '17', '18'].includes(key)) return 'totals';
    if (['12', '13', '19'].includes(key)) return 'adjustments';

    return 'purchases';
  }

  if (['5', '6', '7', '8', '9'].includes(key)) return 'sales';
  if (['1', '2', '3', '4'].includes(key)) return 'purchases';
  if (['12', '13', '14', '15'].includes(key)) return 'totals';

  return 'adjustments';
}

function order(boxes: ReturnBox[]): ReturnBox[] {
  const form = boxes.some((b) => b.key === '6.16') ? 'JO_GST' : 'JO_SPECIAL';
  const list = form === 'JO_GST' ? GST_ORDER : SPECIAL_ORDER;

  return boxes
    .map((b) => ({ ...b, section: sectionOf(form, b.key) }))
    .sort((a, b) => list.indexOf(a.key) - list.indexOf(b.key));
}
