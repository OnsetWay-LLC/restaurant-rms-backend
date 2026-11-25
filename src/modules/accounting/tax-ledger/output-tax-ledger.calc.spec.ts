import {
  buildLedger,
  classifyLines,
  effectiveTreatment,
  normalizeRate,
  taxableBase,
  toReturnFigures,
} from './output-tax-ledger.calc';
import { buildCsv, CSV_BOM } from './output-tax-ledger.csv';
import type {
  OutputGlFigures,
  OutputTaxSourceLine,
} from './output-tax-ledger.types';

const line = (o: Partial<OutputTaxSourceLine> = {}): OutputTaxSourceLine => ({
  document_type: 'pos_invoice',
  document_id: 'd1',
  document_number: 'INV-1',
  document_date: '2026-11-01',
  journal_entry_id: 'je1',
  branch_id: 'b1',
  party_name: null,
  tax_group_code: 'STD',
  tax_treatment: 'standard',
  tax_rate: '16.0000',
  net_amount: '100.0000',
  service_charge_amount: '0.0000',
  tax_amount: '16.0000',
  exempted_by_decision: false,
  gl_tax: '16.0000',
  ...o,
});

const gl = (o: Partial<OutputGlFigures> = {}): OutputGlFigures => ({
  accounts_mapped: true,
  output_vat_net: '16.0000',
  collected: '16.0000',
  reductions: '0.0000',
  net_sales: '100.0000',
  by_source: [],
  ...o,
});

describe('classification', () => {
  it('follows the group treatment and the rate', () => {
    expect(effectiveTreatment(line())).toBe('standard');
    expect(effectiveTreatment(line({ tax_treatment: 'exempt' }))).toBe(
      'exempt',
    );
    expect(
      effectiveTreatment(line({ tax_treatment: 'zero_rated', tax_rate: '0' })),
    ).toBe('zero_rated');
    expect(effectiveTreatment(line({ tax_treatment: null }))).toBe('unknown');
  });

  it('treats a standard group at 0% as zero-rated', () => {
    expect(
      effectiveTreatment(line({ tax_rate: '0.0000', tax_amount: '0.0000' })),
    ).toBe('zero_rated');
  });

  it('puts a line whose tax was waived by an exemption decision in zero-rated', () => {
    expect(
      effectiveTreatment(
        line({ exempted_by_decision: true, tax_amount: '0.0000' }),
      ),
    ).toBe('zero_rated');
    expect(
      effectiveTreatment(
        line({ tax_treatment: 'exempt', exempted_by_decision: true }),
      ),
    ).toBe('exempt');
  });

  it('implies the rate from tax / net when the document has none', () => {
    expect(normalizeRate(null, '200', '8')).toBe('4.0000');
    expect(normalizeRate('16', '1', '1')).toBe('16.0000');
    expect(normalizeRate(null, '0', '0')).toBe('0.0000');
  });

  it('adds the service charge to the base only when the tax was charged on it', () => {
    expect(taxableBase('standard', '100', '10', '16', '16').toFixed(4)).toBe(
      '100.0000',
    );
    expect(taxableBase('standard', '100', '10', '17.6', '16').toFixed(4)).toBe(
      '110.0000',
    );
    expect(taxableBase('exempt', '100', '10', '0', '0').toFixed(4)).toBe(
      '100.0000',
    );
    expect(
      taxableBase('standard', '-100', '-10', '-17.6', '16').toFixed(4),
    ).toBe('-110.0000');
  });
});

describe('buildLedger', () => {
  const rows: OutputTaxSourceLine[] = [
    line(),
    line({
      document_id: 'd2',
      document_number: 'INV-2',
      tax_group_code: 'FOOD4',
      tax_rate: '4.0000',
      net_amount: '50',
      tax_amount: '2',
      gl_tax: '2.001',
    }),
    line({
      document_id: 'd3',
      document_number: 'INV-3',
      tax_group_code: 'ZERO',
      tax_treatment: 'zero_rated',
      tax_rate: '0',
      net_amount: '30',
      tax_amount: '0',
      gl_tax: '0',
    }),
    line({
      document_id: 'd4',
      document_number: 'INV-4',
      tax_group_code: 'EXM',
      tax_treatment: 'exempt',
      tax_rate: '0',
      net_amount: '20',
      tax_amount: '0',
      gl_tax: '0',
    }),
    /* a refund: negative, same group */
    line({
      document_type: 'pos_refund',
      document_id: 'r1',
      document_number: 'RF-1',
      net_amount: '-25',
      tax_amount: '-4',
      gl_tax: '-4',
    }),
    /* a rate the owner added: 2% */
    line({
      document_id: 'd5',
      document_number: 'INV-5',
      tax_group_code: 'TWO',
      tax_rate: '2.0000',
      net_amount: '10',
      tax_amount: '0.2',
      gl_tax: '0.2',
    }),
  ];

  it('groups by treatment, group and rate and nets the refund', () => {
    const r = buildLedger(rows, gl({ output_vat_net: '14.2010' }));
    const std16 = r.summary.find((s) => s.tax_group_code === 'STD');

    expect(std16?.taxable_base).toBe('75.0000');
    expect(std16?.tax_amount).toBe('12.0000');
    expect(std16?.documents).toBe(2);
    expect(r.totals.tax_amount).toBe('14.2000');
    expect(r.totals.zero_rated_amount).toBe('30.0000');
    expect(r.totals.exempt_amount).toBe('20.0000');
    expect(r.totals.taxable_base).toBe('135.0000');
  });

  it('lists the rates the documents carry, never a fixed set', () => {
    const r = buildLedger(rows, gl());

    expect(r.by_rate.map((x) => x.rate)).toEqual([
      '16.0000',
      '4.0000',
      '2.0000',
    ]);
  });

  it('keeps one entry per document with its rounding against the GL', () => {
    const r = buildLedger(rows, gl());
    const d2 = r.documents.find((d) => d.document_id === 'd2');

    expect(r.documents).toHaveLength(6);
    expect(d2?.tax_amount).toBe('2.0000');
    expect(d2?.gl_tax).toBe('2.0010');
    expect(d2?.rounding).toBe('0.0010');
    expect(
      r.by_document_type.find((t) => t.document_type === 'pos_refund')
        ?.tax_amount,
    ).toBe('-4.0000');
  });

  it('reconciles: difference = rounding + GL movements without a document', () => {
    const r = buildLedger(rows, gl({ output_vat_net: '14.2510' }));
    const rec = r.reconciliation;

    expect(rec.ledger_report_tax).toBe('14.2000');
    expect(rec.documents_gl_tax).toBe('14.2010');
    expect(rec.documents_rounding).toBe('0.0010');
    expect(rec.other_gl_movements).toBe('0.0500');
    expect(rec.difference).toBe('0.0510');
    expect(rec.status).toBe('differences');
  });

  it('is reconciled when only the rounding differs', () => {
    const r = buildLedger(rows, gl({ output_vat_net: '14.2010' }));

    expect(r.reconciliation.status).toBe('reconciled');
    expect(r.reconciliation.other_gl_movements).toBe('0.0000');
  });

  it('reports unmapped accounts and documents without a journal entry', () => {
    expect(
      buildLedger(rows, gl({ accounts_mapped: false })).reconciliation.status,
    ).toBe('accounts_not_mapped');

    const noEntry = buildLedger(
      [line({ gl_tax: null, journal_entry_id: null })],
      gl(),
    );

    expect(noEntry.reconciliation.documents_without_gl).toBe(1);
    expect(noEntry.reconciliation.status).toBe('differences');
  });

  it('feeds the tax return with the actual rates', () => {
    const r = buildLedger(rows, gl());
    const figures = toReturnFigures(r.classified, r.totals, r.reconciliation);

    expect(figures.by_rate).toEqual([
      { rate: '16.0000', value: '75.0000', tax: '12.0000' },
      { rate: '4.0000', value: '50.0000', tax: '2.0000' },
      { rate: '2.0000', value: '10.0000', tax: '0.2000' },
    ]);
    expect(figures.zero_rated).toBe('30.0000');
    expect(figures.exempt).toBe('20.0000');
    expect(figures.documents).toBe(6);
    expect(figures.unknown.lines).toBe(0);
  });

  it('keeps lines without a tax group apart', () => {
    const r = buildLedger(
      [
        line({
          tax_group_code: null,
          tax_treatment: null,
          tax_rate: null,
          net_amount: '10',
          tax_amount: '1.6',
        }),
      ],
      gl(),
    );
    const figures = toReturnFigures(r.classified, r.totals, r.reconciliation);

    expect(figures.unknown).toEqual({
      value: '10.0000',
      tax: '1.6000',
      lines: 1,
    });
    expect(figures.by_rate).toEqual([]);
  });

  it('rounds half up to 4 decimals and sums exactly', () => {
    const r = buildLedger(
      [
        line({ net_amount: '0.33335', tax_amount: '0.00005', gl_tax: null }),
        line({
          document_id: 'x',
          net_amount: '0.33335',
          tax_amount: '0.00005',
          gl_tax: null,
        }),
      ],
      gl(),
    );

    expect(r.totals.net_amount).toBe('0.6667');
    expect(r.totals.tax_amount).toBe('0.0001');
    expect(classifyLines([line({ net_amount: '1' })])[0].base).toBe('1.0000');
  });
});

describe('csv', () => {
  it('starts with a UTF-8 BOM, quotes texts and neutralises formulas', () => {
    const csv = buildCsv(['a', 'b'], [['=1+1', 5]]);

    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(CSV_BOM).toBe('\uFEFF');
    expect(csv).toContain('"\'=1+1",5');
    expect(csv.endsWith('\r\n')).toBe(true);
  });
});

describe('empty lines', () => {
  it('ignores a line with no tax group and no amount', () => {
    const r = buildLedger(
      [
        line(),
        line({
          tax_group_code: null,
          tax_treatment: null,
          tax_rate: null,
          net_amount: '0',
          service_charge_amount: '0',
          tax_amount: '0',
        }),
      ],
      gl(),
    );

    expect(r.classified).toHaveLength(1);
    expect(
      toReturnFigures(r.classified, r.totals, r.reconciliation).unknown.lines,
    ).toBe(0);
  });
});
