import { csvAmount, csvText } from '../reports/ledger-csv';

import type {
  OutputTaxDocument,
  OutputTaxReconciliation,
  OutputTaxSummaryRow,
  OutputTaxTotals,
} from './output-tax-ledger.types';

/* UTF-8 byte order mark, so Excel shows Arabic text */
export const CSV_BOM = '\uFEFF';

export type CsvCell = string | number | null | undefined;

/* BOM + CRLF line ends; texts quoted (and neutralised against spreadsheet formulas), amounts bare */
export function buildCsv(headers: string[], rows: CsvCell[][]): string {
  const cell = (value: CsvCell): string =>
    typeof value === 'number' ? String(value) : csvText(value);

  return (
    CSV_BOM +
    [headers, ...rows]
      .map((row) => row.map((value) => cell(value)).join(','))
      .join('\r\n') +
    '\r\n'
  );
}

export const amountCell = (value: string | null | undefined): number | string =>
  csvAmount(value);

const HEADERS = [
  'section',
  'document_type',
  'document_number',
  'document_date',
  'party',
  'tax_group_code',
  'tax_treatment',
  'tax_rate',
  'taxable_base',
  'zero_rated_amount',
  'exempt_amount',
  'unknown_amount',
  'tax_amount',
  'gl_tax',
  'rounding',
  'note',
];

/* the summary, every document line, the totals and the reconciliation, in one table */
export function outputLedgerCsv(input: {
  summary: OutputTaxSummaryRow[];
  totals: OutputTaxTotals;
  documents: OutputTaxDocument[];
  reconciliation: OutputTaxReconciliation;
}): { csv: string; rows: number } {
  const rows: CsvCell[][] = [];

  for (const s of input.summary) {
    rows.push([
      'SUMMARY',
      '',
      '',
      '',
      '',
      s.tax_group_code,
      s.tax_treatment,
      amountCell(s.tax_rate),
      amountCell(s.taxable_base),
      amountCell(s.zero_rated_amount),
      amountCell(s.exempt_amount),
      amountCell(s.unknown_amount),
      amountCell(s.tax_amount),
      '',
      '',
      '',
    ]);
  }

  const t = input.totals;

  rows.push([
    'SUMMARY_TOTAL',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    amountCell(t.taxable_base),
    amountCell(t.zero_rated_amount),
    amountCell(t.exempt_amount),
    amountCell(t.unknown_amount),
    amountCell(t.tax_amount),
    '',
    '',
    '',
  ]);

  for (const d of input.documents) {
    d.lines.forEach((line, index) => {
      rows.push([
        'DOCUMENT',
        d.document_type,
        d.document_number,
        d.document_date,
        d.party_name,
        line.tax_group_code,
        line.tax_treatment,
        amountCell(line.tax_rate),
        amountCell(line.taxable_base),
        amountCell(line.zero_rated_amount),
        amountCell(line.exempt_amount),
        amountCell(line.unknown_amount),
        amountCell(line.tax_amount),
        /* the GL figure belongs to the document, not to each of its lines */
        index === 0 ? amountCell(d.gl_tax) : '',
        index === 0 ? amountCell(d.rounding) : '',
        line.exempted_by_decision ? 'exempted by decision' : '',
      ]);
    });
  }

  const r = input.reconciliation;
  const rec = (label: string, value: string): CsvCell[] => [
    'RECONCILIATION',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    amountCell(value),
    '',
    '',
    label,
  ];

  rows.push(
    rec('ledger report tax', r.ledger_report_tax),
    rec('general ledger output VAT', r.gl_output_vat),
    rec('difference (gl - report)', r.difference),
    rec('of which bills rounding', r.documents_rounding),
    rec('of which GL movements without a document here', r.other_gl_movements),
  );
  rows.push([
    'RECONCILIATION',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    `status: ${r.status}`,
  ]);

  return { csv: buildCsv(HEADERS, rows), rows: rows.length };
}
