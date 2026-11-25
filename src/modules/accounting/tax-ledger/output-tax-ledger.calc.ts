import Decimal from 'decimal.js';

import type { OutputLedgerFigures } from '../tax-returns/tax-return.types';

import type {
  ClassifiedOutputLine,
  EffectiveTreatment,
  OutputDocumentType,
  OutputGlFigures,
  OutputTaxDocument,
  OutputTaxDocumentLine,
  OutputTaxDocumentTypeTotal,
  OutputTaxRateRow,
  OutputTaxReconciliation,
  OutputTaxSourceLine,
  OutputTaxSummaryRow,
  OutputTaxTotals,
} from './output-tax-ledger.types';

/*
 * Pure functions of the OUTPUT tax ledger: classification, grouping,
 * rounding and reconciliation. No database access, no Nest.
 *
 * Money is Decimal; every figure leaves as a string with 4 decimals
 * (ROUND_HALF_UP, the Decimal default). Lines are summed exactly and
 * rounded once, so a total is always the sum of the rows it shows.
 */
const DP = 4;
const Z = new Decimal(0);
/* a difference below this is not a difference (a tenth of a fils) */
export const RECONCILIATION_TOLERANCE = new Decimal('0.001');

const fmt = (value: Decimal): string => value.toFixed(DP);
const sum = (values: Decimal[]): Decimal =>
  values.reduce((total, value) => total.plus(value), Z);

/* the rate of a line, 4 decimals; when the document carries none it is implied by tax / net */
export function normalizeRate(
  rate: string | null,
  net: Decimal.Value,
  tax: Decimal.Value,
): string {
  if (rate !== null && rate !== '') return new Decimal(rate).toFixed(DP);

  const base = new Decimal(net);

  if (base.isZero()) return fmt(Z);

  return new Decimal(tax)
    .dividedBy(base)
    .times(100)
    .toDecimalPlaces(2)
    .toFixed(DP);
}

/*
 * The base the tax was charged on. The tax engine charges tax on the
 * service charge only when the owner turned that on, and the document
 * does not say so: the base that explains the tax (net, or net +
 * service charge) is the one used. Not standard: the net.
 */
export function taxableBase(
  treatment: EffectiveTreatment,
  net: Decimal.Value,
  serviceCharge: Decimal.Value,
  tax: Decimal.Value,
  rate: Decimal.Value,
): Decimal {
  const n = new Decimal(net);

  if (treatment !== 'standard') return n;

  const sc = new Decimal(serviceCharge);
  const r = new Decimal(rate).dividedBy(100);

  if (sc.isZero() || r.isZero()) return n;

  const t = new Decimal(tax);
  const without = n.times(r).minus(t).abs();
  const withCharge = n.plus(sc).times(r).minus(t).abs();

  return withCharge.lt(without) ? n.plus(sc) : n;
}

export function effectiveTreatment(
  line: Pick<
    OutputTaxSourceLine,
    'tax_treatment' | 'exempted_by_decision' | 'tax_amount' | 'tax_rate'
  >,
): EffectiveTreatment {
  const treatment = line.tax_treatment;

  if (treatment === 'exempt') return 'exempt';
  if (treatment === 'zero_rated') return 'zero_rated';
  if (treatment !== 'standard') return 'unknown';

  /* tax waived by an invoice exemption decision */
  if (line.exempted_by_decision) return 'zero_rated';

  /* a standard group at a 0% rate charges nothing: zero-rated */
  const rate = new Decimal(
    line.tax_rate === null || line.tax_rate === '' ? 1 : line.tax_rate,
  );

  return rate.isZero() && new Decimal(line.tax_amount).isZero()
    ? 'zero_rated'
    : 'standard';
}

/* an empty line with no tax group (a snapshot line without tax figures and no amount) carries nothing to classify */
const isEmptyUnknown = (row: OutputTaxSourceLine): boolean =>
  row.tax_treatment === null &&
  row.tax_group_code === null &&
  new Decimal(row.net_amount).isZero() &&
  new Decimal(row.service_charge_amount).isZero() &&
  new Decimal(row.tax_amount).isZero();

export function classifyLines(
  rows: OutputTaxSourceLine[],
): ClassifiedOutputLine[] {
  return rows
    .filter((row) => !isEmptyUnknown(row))
    .map((row) => {
      const treatment = effectiveTreatment(row);
      const rate = normalizeRate(row.tax_rate, row.net_amount, row.tax_amount);
      const base = taxableBase(
        treatment,
        row.net_amount,
        row.service_charge_amount,
        row.tax_amount,
        rate,
      );

      return { ...row, treatment, rate, base: fmt(base) };
    });
}

interface Acc {
  base: Decimal;
  zero: Decimal;
  exempt: Decimal;
  unknown: Decimal;
  tax: Decimal;
  net: Decimal;
  lines: number;
  docs: Set<string>;
}

const emptyAcc = (): Acc => ({
  base: Z,
  zero: Z,
  exempt: Z,
  unknown: Z,
  tax: Z,
  net: Z,
  lines: 0,
  docs: new Set<string>(),
});

function addTo(acc: Acc, line: ClassifiedOutputLine): void {
  const net = new Decimal(line.net_amount);

  if (line.treatment === 'standard') acc.base = acc.base.plus(line.base);
  else if (line.treatment === 'zero_rated') acc.zero = acc.zero.plus(net);
  else if (line.treatment === 'exempt') acc.exempt = acc.exempt.plus(net);
  else acc.unknown = acc.unknown.plus(net);

  acc.tax = acc.tax.plus(line.tax_amount);
  acc.net = acc.net.plus(net);
  acc.lines += 1;
  acc.docs.add(`${line.document_type}:${line.document_id}`);
}

const TREATMENT_ORDER: EffectiveTreatment[] = [
  'standard',
  'zero_rated',
  'exempt',
  'unknown',
];

/* by treatment, tax group and rate (the rows of the summary table) */
export function summarize(
  lines: ClassifiedOutputLine[],
): OutputTaxSummaryRow[] {
  const groups = new Map<string, { row: OutputTaxSummaryRow; acc: Acc }>();

  for (const line of lines) {
    const key = `${line.treatment}|${line.tax_group_code ?? ''}|${line.rate}`;
    const found = groups.get(key);
    const acc = found ? found.acc : emptyAcc();

    addTo(acc, line);

    if (!found) {
      groups.set(key, {
        acc,
        row: {
          tax_treatment: line.treatment,
          tax_group_code: line.tax_group_code,
          tax_rate: line.rate,
          taxable_base: '',
          zero_rated_amount: '',
          exempt_amount: '',
          unknown_amount: '',
          tax_amount: '',
          net_amount: '',
          lines: 0,
          documents: 0,
        },
      });
    }
  }

  return [...groups.values()]
    .map(({ row, acc }) => ({
      ...row,
      taxable_base: fmt(acc.base),
      zero_rated_amount: fmt(acc.zero),
      exempt_amount: fmt(acc.exempt),
      unknown_amount: fmt(acc.unknown),
      tax_amount: fmt(acc.tax),
      net_amount: fmt(acc.net),
      lines: acc.lines,
      documents: acc.docs.size,
    }))
    .sort(
      (a, b) =>
        TREATMENT_ORDER.indexOf(a.tax_treatment) -
          TREATMENT_ORDER.indexOf(b.tax_treatment) ||
        new Decimal(b.tax_rate).comparedTo(a.tax_rate) ||
        (a.tax_group_code ?? '').localeCompare(b.tax_group_code ?? ''),
    );
}

export function totalsOf(rows: OutputTaxSummaryRow[]): OutputTaxTotals {
  const col = (key: keyof OutputTaxTotals): string =>
    fmt(sum(rows.map((row) => new Decimal(row[key]))));

  return {
    taxable_base: col('taxable_base'),
    zero_rated_amount: col('zero_rated_amount'),
    exempt_amount: col('exempt_amount'),
    unknown_amount: col('unknown_amount'),
    tax_amount: col('tax_amount'),
    net_amount: col('net_amount'),
  };
}

/* standard-rated sales by the rate the documents carry (all groups together), highest rate first */
export function byRate(lines: ClassifiedOutputLine[]): OutputTaxRateRow[] {
  const rates = new Map<string, { base: Decimal; tax: Decimal }>();

  for (const line of lines) {
    if (line.treatment !== 'standard') continue;

    const found = rates.get(line.rate) ?? { base: Z, tax: Z };

    found.base = found.base.plus(line.base);
    found.tax = found.tax.plus(line.tax_amount);
    rates.set(line.rate, found);
  }

  return [...rates.entries()]
    .sort((a, b) => new Decimal(b[0]).comparedTo(a[0]))
    .map(([rate, v]) => ({
      rate,
      taxable_base: fmt(v.base),
      tax_amount: fmt(v.tax),
    }));
}

/* one entry per document with its lines grouped by tax group and rate */
export function buildDocuments(
  lines: ClassifiedOutputLine[],
): OutputTaxDocument[] {
  const docs = new Map<
    string,
    {
      doc: OutputTaxDocument;
      groups: Map<string, Acc & { line: OutputTaxDocumentLine }>;
    }
  >();

  for (const line of lines) {
    const key = `${line.document_type}:${line.document_id}`;
    let entry = docs.get(key);

    if (!entry) {
      entry = {
        doc: {
          document_type: line.document_type,
          document_id: line.document_id,
          document_number: line.document_number,
          document_date: line.document_date,
          journal_entry_id: line.journal_entry_id,
          branch_id: line.branch_id,
          party_name: line.party_name,
          net_amount: '',
          tax_amount: '',
          gl_tax: line.gl_tax === null ? null : fmt(new Decimal(line.gl_tax)),
          rounding: null,
          lines: [],
        },
        groups: new Map(),
      };
      docs.set(key, entry);
    }

    const gkey = `${line.treatment}|${line.tax_group_code ?? ''}|${line.rate}|${String(line.exempted_by_decision)}`;
    let group = entry.groups.get(gkey);

    if (!group) {
      group = {
        ...emptyAcc(),
        line: {
          tax_group_code: line.tax_group_code,
          tax_treatment: line.treatment,
          tax_rate: line.rate,
          taxable_base: '',
          zero_rated_amount: '',
          exempt_amount: '',
          unknown_amount: '',
          tax_amount: '',
          net_amount: '',
          exempted_by_decision: line.exempted_by_decision,
        },
      };
      entry.groups.set(gkey, group);
    }

    addTo(group, line);
  }

  return [...docs.values()]
    .map(({ doc, groups }) => {
      const docLines = [...groups.values()].map((g) => ({
        ...g.line,
        taxable_base: fmt(g.base),
        zero_rated_amount: fmt(g.zero),
        exempt_amount: fmt(g.exempt),
        unknown_amount: fmt(g.unknown),
        tax_amount: fmt(g.tax),
        net_amount: fmt(g.net),
      }));
      const net = sum(docLines.map((l) => new Decimal(l.net_amount)));
      const tax = sum(docLines.map((l) => new Decimal(l.tax_amount)));

      return {
        ...doc,
        net_amount: fmt(net),
        tax_amount: fmt(tax),
        rounding:
          doc.gl_tax === null ? null : fmt(new Decimal(doc.gl_tax).minus(tax)),
        lines: docLines,
      };
    })
    .sort(
      (a, b) =>
        a.document_date.localeCompare(b.document_date) ||
        a.document_number.localeCompare(b.document_number) ||
        a.document_type.localeCompare(b.document_type),
    );
}

export function totalsByDocumentType(
  docs: OutputTaxDocument[],
): OutputTaxDocumentTypeTotal[] {
  const types = new Map<
    OutputDocumentType,
    { n: number; net: Decimal; tax: Decimal }
  >();

  for (const doc of docs) {
    const found = types.get(doc.document_type) ?? { n: 0, net: Z, tax: Z };

    found.n += 1;
    found.net = found.net.plus(doc.net_amount);
    found.tax = found.tax.plus(doc.tax_amount);
    types.set(doc.document_type, found);
  }

  return [...types.entries()]
    .map(([document_type, v]) => ({
      document_type,
      documents: v.n,
      net_amount: fmt(v.net),
      tax_amount: fmt(v.tax),
    }))
    .sort((a, b) => a.document_type.localeCompare(b.document_type));
}

const NOTE =
  'difference = GL output VAT − ledger report tax = documents_rounding (the bill rounding the sale posts to the tax account) + other_gl_movements (entries on the output VAT accounts that belong to no document of this report). Cash-voucher payments to the authority are not output movements.';

/*
 * Ledger report against the general ledger. `difference` is split into
 * the bills' rounding (expected, a fils or two per bill) and GL
 * movements without a document here (to be explained by the accountant).
 */
export function reconcile(
  docs: OutputTaxDocument[],
  totals: OutputTaxTotals,
  gl: OutputGlFigures,
): OutputTaxReconciliation {
  const reportTax = new Decimal(totals.tax_amount);
  const withGl = docs.filter((d) => d.gl_tax !== null);
  const docsGl = sum(withGl.map((d) => new Decimal(d.gl_tax as string)));
  const docsTax = sum(withGl.map((d) => new Decimal(d.tax_amount)));
  const rounding = docsGl.minus(docsTax);
  const glNet = new Decimal(gl.output_vat_net);
  const difference = glNet.minus(reportTax);
  const other = glNet.minus(docsGl);
  const withoutGl = docs.length - withGl.length;

  let status: OutputTaxReconciliation['status'] = 'reconciled';

  if (!gl.accounts_mapped) status = 'accounts_not_mapped';
  else if (other.abs().gt(RECONCILIATION_TOLERANCE) || withoutGl > 0)
    status = 'differences';

  return {
    status,
    accounts_mapped: gl.accounts_mapped,
    ledger_report_tax: fmt(reportTax),
    gl_output_vat: fmt(glNet),
    difference: fmt(difference),
    documents_rounding: fmt(rounding),
    other_gl_movements: fmt(other),
    documents_gl_tax: fmt(docsGl),
    documents_without_gl: withoutGl,
    gl_by_source: gl.by_source,
    gl_net_sales: fmt(new Decimal(gl.net_sales)),
    ledger_report_net: totals.net_amount,
    tolerance: fmt(RECONCILIATION_TOLERANCE),
    note: NOTE,
  };
}

/* what the tax return takes from the ledger: the sales boxes by actual rate */
export function toReturnFigures(
  lines: ClassifiedOutputLine[],
  totals: OutputTaxTotals,
  reconciliation: OutputTaxReconciliation,
): OutputLedgerFigures {
  const unknownLines = lines.filter((l) => l.treatment === 'unknown');
  const nonTaxable = lines.filter(
    (l) => l.treatment === 'zero_rated' || l.treatment === 'exempt',
  );

  return {
    documents: new Set(lines.map((l) => `${l.document_type}:${l.document_id}`))
      .size,
    by_rate: byRate(lines).map((r) => ({
      rate: r.rate,
      value: r.taxable_base,
      tax: r.tax_amount,
    })),
    zero_rated: totals.zero_rated_amount,
    exempt: totals.exempt_amount,
    unknown: {
      value: fmt(sum(unknownLines.map((l) => new Decimal(l.net_amount)))),
      tax: fmt(sum(unknownLines.map((l) => new Decimal(l.tax_amount)))),
      lines: unknownLines.length,
    },
    tax_on_non_taxable: fmt(
      sum(nonTaxable.map((l) => new Decimal(l.tax_amount))),
    ),
    report_tax: totals.tax_amount,
    gl_output_vat: reconciliation.gl_output_vat,
    difference: reconciliation.difference,
    documents_rounding: reconciliation.documents_rounding,
    other_gl_movements: reconciliation.other_gl_movements,
    reconciliation_status: reconciliation.status,
  };
}

/* the whole report body from the raw lines (the service adds paging) */
export function buildLedger(
  rows: OutputTaxSourceLine[],
  gl: OutputGlFigures,
): {
  classified: ClassifiedOutputLine[];
  summary: OutputTaxSummaryRow[];
  by_rate: OutputTaxRateRow[];
  totals: OutputTaxTotals;
  by_document_type: OutputTaxDocumentTypeTotal[];
  documents: OutputTaxDocument[];
  reconciliation: OutputTaxReconciliation;
} {
  const classified = classifyLines(rows);
  const summary = summarize(classified);
  const totals = totalsOf(summary);
  const documents = buildDocuments(classified);

  return {
    classified,
    summary,
    by_rate: byRate(classified),
    totals,
    by_document_type: totalsByDocumentType(documents),
    documents,
    reconciliation: reconcile(documents, totals, gl),
  };
}
