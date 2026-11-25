import { amountCell, buildCsv } from '../tax-ledger/output-tax-ledger.csv';
import type { CsvCell } from '../tax-ledger/output-tax-ledger.csv';

import type { CalculatedReturn, TaxReturnRow } from './tax-return.types';

const HEADERS = [
  'section',
  'key',
  'label',
  'value',
  'value_source',
  'tax',
  'tax_source',
  'note',
];

/*
 * The internal return as a flat CSV: header facts, every box with the
 * source of its figures, the rates behind the sales boxes, the output
 * tax ledger totals that support them, and the warnings.
 */
export function taxReturnCsv(
  row: TaxReturnRow | null,
  computed: CalculatedReturn,
  period: { from: string; to: string },
): { csv: string; rows: number } {
  const rows: CsvCell[][] = [];
  const fact = (label: string, value: string | null | undefined): void => {
    rows.push(['HEADER', '', label, value ?? '', '', '', '', '']);
  };

  fact('form', computed.form_code);
  fact('period_from', period.from);
  fact('period_to', period.to);
  fact('status', row?.status ?? 'preview');
  fact('return_type', row?.return_type ?? 'regular');
  fact('book_branch_id', row?.book_branch_id);
  fact('branch_id', row?.branch_id);
  fact('complete', computed.complete ? 'yes' : 'no');
  fact('net_payable (+ payable / - refundable)', computed.net_payable);
  fact('snapshot_hash', row?.snapshot_hash);
  fact('filing_reference', row?.filing_reference);
  fact('notice', 'Internal return - not an official filing');

  for (const box of computed.boxes) {
    const note = [
      box.memo ? 'memo (not added to totals)' : '',
      box.required_source ?? '',
    ]
      .filter((part) => part !== '')
      .join('; ');

    rows.push([
      'BOX',
      box.key,
      box.label,
      amountCell(box.value?.amount),
      box.value?.source ?? '',
      amountCell(box.tax?.amount),
      box.tax?.source ?? '',
      note,
    ]);

    for (const rate of box.rates ?? []) {
      rows.push([
        'BOX_RATE',
        box.key,
        `rate ${rate.rate}%`,
        amountCell(rate.value),
        'documents',
        amountCell(rate.tax),
        'documents',
        '',
      ]);
    }
  }

  const led = computed.output_ledger;

  if (led) {
    const line = (label: string, value: string, tax = ''): void => {
      rows.push([
        'OUTPUT_LEDGER',
        '',
        label,
        amountCell(value),
        '',
        amountCell(tax),
        '',
        '',
      ]);
    };

    for (const rate of led.by_rate) {
      line(`standard-rated sales at ${rate.rate}%`, rate.value, rate.tax);
    }

    line('zero-rated sales', led.zero_rated);
    line('exempt sales', led.exempt);
    line(
      'lines without a tax group (excluded)',
      led.unknown.value,
      led.unknown.tax,
    );
    line('output tax per documents', '', led.report_tax);
    line('output VAT per general ledger', '', led.gl_output_vat);
    line('difference (gl - documents)', '', led.difference);
    line('  of which bills rounding', '', led.documents_rounding);
    line(
      '  of which GL movements without a document',
      '',
      led.other_gl_movements,
    );
    rows.push([
      'OUTPUT_LEDGER',
      '',
      'reconciliation status',
      '',
      '',
      '',
      '',
      led.reconciliation_status,
    ]);
    rows.push([
      'OUTPUT_LEDGER',
      '',
      'documents',
      led.documents,
      '',
      '',
      '',
      '',
    ]);
  }

  for (const warning of computed.warnings) {
    rows.push(['WARNING', warning.code, warning.message, '', '', '', '', '']);
  }

  return { csv: buildCsv(HEADERS, rows), rows: rows.length };
}
