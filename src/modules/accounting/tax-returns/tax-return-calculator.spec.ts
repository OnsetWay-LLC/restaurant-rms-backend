import { calculateReturn } from './tax-return-calculator';
import type {
  CalculatorInput,
  OutputLedgerFigures,
  PurchaseDocLine,
  ReturnBox,
} from './tax-return.types';

const box = (boxes: ReturnBox[], key: string): ReturnBox =>
  boxes.find((b) => b.key === key) as ReturnBox;

const MANUAL = {
  '7': { value: '0' },
  '8': { value: '0' },
  '9': { value: '0' },
  '10': { value: '0' },
  '11': { tax: '0' },
  '1': { tax: '0' },
  '3.16': { value: '0', tax: '0' },
  '3.10': { value: '0', tax: '0' },
  '3.4': { value: '0', tax: '0' },
  '3.x': { value: '0', tax: '0' },
  '3.0': { value: '0' },
  '3.S': { value: '0', tax: '0' },
  '4': { value: '0' },
  '5': { value: '0' },
};

const base: CalculatorInput = {
  form: 'JO_GST',
  sales: { net: '2945.0000', tax: '471.2000' },
  configured_rates: [16, 10, 4],
  purchases: [],
  prior_carry: null,
  manual: {},
};

const doc = (o: Partial<PurchaseDocLine> = {}): PurchaseDocLine => ({
  document_type: 'invoice',
  document_id: 'd1',
  treatment: 'standard',
  tax_rate: '16.0000',
  target: 'expense',
  review_status: 'eligible',
  net_amount: '100',
  tax_amount: '16',
  ...o,
});

describe('calculateReturn (JO_GST)', () => {
  it('puts the ledger sales in the column of the configured rate', () => {
    const r = calculateReturn(base);

    expect(box(r.boxes, '6.16').tax?.amount).toBe('471.2000');
    expect(r.complete).toBe(false);
  });

  it('does not assume 16%: a configured 15% goes to the other-rates column', () => {
    const r = calculateReturn({
      ...base,
      sales: { net: '100', tax: '15' },
      configured_rates: [15],
    });

    expect(box(r.boxes, '6.x').tax?.amount).toBe('15.0000');
    expect(box(r.boxes, '6.16').tax?.amount).toBe('0.0000');
  });

  it('excludes unreviewed purchase documents and blocks completion', () => {
    const r = calculateReturn({
      ...base,
      manual: MANUAL,
      purchases: [
        doc(),
        doc({ document_id: 'd2', review_status: 'unreviewed' }),
      ],
    });

    expect(r.complete).toBe(false);
    expect(box(r.boxes, '2.16').tax?.amount).toBe('16.0000');
  });

  it('nets a supplier return and computes box 14', () => {
    const r = calculateReturn({
      ...base,
      manual: MANUAL,
      purchases: [
        doc(),
        doc({
          document_id: 'r',
          document_type: 'supplier_return',
          net_amount: '-25',
          tax_amount: '-4',
        }),
      ],
    });

    expect(r.complete).toBe(true);
    expect(box(r.boxes, '2.16').tax?.amount).toBe('12.0000');
    expect(box(r.boxes, '14').tax?.amount).toBe('459.2000');
    expect(r.net_payable).toBe('459.2000');
  });

  it('carries a credit to the next period (box 18)', () => {
    const r = calculateReturn({
      ...base,
      sales: { net: '0', tax: '0' },
      manual: MANUAL,
      purchases: [doc()],
    });

    expect(box(r.boxes, '15').tax?.amount).toBe('16.0000');
    expect(box(r.boxes, '18').tax?.amount).toBe('16.0000');
  });
});

const ledger = (o: Partial<OutputLedgerFigures> = {}): OutputLedgerFigures => ({
  documents: 10,
  by_rate: [
    { rate: '16.0000', value: '1000.0000', tax: '160.0000' },
    { rate: '4.0000', value: '500.0000', tax: '20.0000' },
    { rate: '2.0000', value: '100.0000', tax: '2.0000' },
  ],
  zero_rated: '300.0000',
  exempt: '200.0000',
  unknown: { value: '0.0000', tax: '0.0000', lines: 0 },
  tax_on_non_taxable: '0.0000',
  report_tax: '182.0000',
  gl_output_vat: '182.0000',
  difference: '0.0000',
  documents_rounding: '0.0000',
  other_gl_movements: '0.0000',
  reconciliation_status: 'reconciled',
  ...o,
});

const codes = (r: { warnings: { code: string }[] }): string[] =>
  r.warnings.map((w) => w.code);

describe('calculateReturn (JO_GST) with the output tax ledger', () => {
  const withLedger: CalculatorInput = {
    ...base,
    sales: { net: '1600', tax: '182' },
    configured_rates: [16, 4, 2],
    output_ledger: ledger(),
  };

  it('splits the sales by the rate of the documents, other rates in column x', () => {
    const r = calculateReturn(withLedger);

    expect(box(r.boxes, '6.16').value?.amount).toBe('1000.0000');
    expect(box(r.boxes, '6.16').tax?.source).toBe('documents');
    expect(box(r.boxes, '6.4').tax?.amount).toBe('20.0000');
    expect(box(r.boxes, '6.x').tax?.amount).toBe('2.0000');
    expect(box(r.boxes, '6.x').rates).toEqual([
      { rate: '2.0000', value: '100.0000', tax: '2.0000' },
    ]);
    expect(box(r.boxes, '6').tax?.amount).toBe('182.0000');
    expect(codes(r)).toContain('SALES_BY_RATE_FROM_LEDGER');
    expect(codes(r)).toContain('SALES_OTHER_RATES_IN_COLUMN_X');
    expect(codes(r)).not.toContain('SALES_RATE_NOT_CONFIGURED');
  });

  it('fills the zero-rated and exempt boxes from the documents and leaves exports manual', () => {
    const r = calculateReturn(withLedger);

    expect(box(r.boxes, '7').value).toEqual({
      amount: '300.0000',
      source: 'documents',
    });
    expect(box(r.boxes, '10').value).toEqual({
      amount: '200.0000',
      source: 'documents',
    });
    expect(box(r.boxes, '8').value?.source).toBe('needs_input');
    expect(r.complete).toBe(false);
  });

  it('a typed figure overrides the ledger', () => {
    const r = calculateReturn({
      ...withLedger,
      manual: { '7': { value: '50' }, '6.16': { value: '1', tax: '0.16' } },
    });

    expect(box(r.boxes, '7').value).toEqual({
      amount: '50.0000',
      source: 'manual',
    });
    expect(box(r.boxes, '6.16').value?.source).toBe('manual');
    expect(codes(r)).not.toContain('SALES_BY_RATE_FROM_LEDGER');
  });

  it('is complete once the manual-only boxes are typed', () => {
    const r = calculateReturn({ ...withLedger, manual: MANUAL });

    expect(r.complete).toBe(true);
    expect(r.output_ledger?.documents).toBe(10);
    expect(box(r.boxes, '14').tax?.amount).toBe('182.0000');
  });

  it('warns about a rate that is not configured', () => {
    expect(
      codes(calculateReturn({ ...withLedger, configured_rates: [16, 4] })),
    ).toContain('SALES_RATE_NOT_CONFIGURED');
  });

  it('blocks completion for lines without a tax group', () => {
    const r = calculateReturn({
      ...withLedger,
      manual: MANUAL,
      output_ledger: ledger({
        unknown: { value: '10.0000', tax: '1.6000', lines: 2 },
      }),
    });

    expect(r.complete).toBe(false);
    expect(codes(r)).toContain('SALES_LINES_WITHOUT_TAX_GROUP');
  });

  it('flags a ledger that differs from the general ledger', () => {
    const r = calculateReturn({
      ...withLedger,
      output_ledger: ledger({
        reconciliation_status: 'differences',
        other_gl_movements: '5.0000',
      }),
    });

    expect(codes(r)).toContain('OUTPUT_TAX_LEDGER_DIFFERS_FROM_GL');
    expect(codes(r)).toContain('OUTPUT_VAT_RECONCILIATION');
  });

  it('falls back to the ledger totals when the output ledger has no documents', () => {
    const r = calculateReturn({
      ...base,
      output_ledger: ledger({ documents: 0, by_rate: [] }),
    });

    expect(box(r.boxes, '6.16').tax?.amount).toBe('471.2000');
    expect(box(r.boxes, '6.16').tax?.source).toBe('ledger');
    expect(box(r.boxes, '7').value?.source).toBe('needs_input');
    expect(codes(r)).toContain('OUTPUT_LEDGER_EMPTY');
  });
});
