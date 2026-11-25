import { calculateReturn } from '../tax-returns/tax-return-calculator';
import type {
  CalculatorInput,
  OutputLedgerFigures,
  PurchaseDocLine,
} from '../tax-returns/tax-return.types';

import { evaluateReturn } from './tax-engine';
import type {
  CustomsLineFact,
  EngineResult,
  ManualInputs,
  ReturnFacts,
  SalesLineFact,
  SpecialLineFact,
  TemplateDef,
} from './tax-engine.types';
import {
  GENERIC_VAT_TEMPLATE,
  JO_GST_TEMPLATE,
  JO_SPECIAL_TEMPLATE,
} from './tax-template.defaults';
import { validateTemplate } from './tax-template-validator';

const MANUAL: ManualInputs = {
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

const emptyFacts = (o: Partial<ReturnFacts> = {}): ReturnFacts => ({
  period: { from: '2026-01-01', to: '2026-02-28' },
  configured_rates: [16, 10, 4],
  sales: {
    available: true,
    documents: 0,
    lines: [],
    gl_net_sales: '0',
    gl_output_tax: '0',
  },
  purchases: [],
  customs: [],
  special: [],
  adjustments: { registrant: '0', department: '0', count: 0 },
  prior: null,
  gl: {
    vat_accounts_mapped: true,
    net_sales: '0',
    output_tax: '0',
    input_tax: '0',
    opening_balance: '0',
  },
  ...o,
});

const line = (o: Partial<SalesLineFact> = {}): SalesLineFact => ({
  document_type: 'pos_invoice',
  document_id: 'i1',
  tax_group_code: 'STD',
  treatment: 'standard',
  report_class: 'standard',
  rate: '16.0000',
  net: '100',
  base: '100',
  tax: '16',
  item_id: null,
  quantity: null,
  ...o,
});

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

const box = (r: EngineResult, key: string): EngineResult['boxes'][number] => {
  const found = r.boxes.find((b) => b.key === key);

  if (!found) throw new Error(`no box ${key}`);

  return found;
};

const codes = (r: { warnings: { code: string }[] }): string[] =>
  r.warnings.map((w) => w.code);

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

/* the same input the old calculator takes, as facts for the engine */
function factsFromOld(input: CalculatorInput): ReturnFacts {
  const led = input.output_ledger;
  const lines: SalesLineFact[] = [];

  if (led) {
    for (const r of led.by_rate)
      lines.push(
        line({ rate: r.rate, base: r.value, net: r.value, tax: r.tax }),
      );

    if (led.zero_rated !== '0.0000') {
      lines.push(
        line({
          treatment: 'zero_rated',
          report_class: 'zero_rated',
          rate: '0.0000',
          net: led.zero_rated,
          base: led.zero_rated,
          tax: '0',
        }),
      );
    }

    if (led.exempt !== '0.0000') {
      lines.push(
        line({
          treatment: 'exempt',
          report_class: 'exempt',
          rate: '0.0000',
          net: led.exempt,
          base: led.exempt,
          tax: '0',
        }),
      );
    }
  }

  return emptyFacts({
    configured_rates: input.configured_rates,
    sales: {
      available: true,
      documents: led?.documents ?? 0,
      lines,
      gl_net_sales: input.sales.net,
      gl_output_tax: input.sales.tax,
      ledger: led,
    },
    purchases: input.purchases,
    prior:
      input.prior_carry === null
        ? null
        : {
            return_id: 'p',
            period_to: '2025-12-31',
            boxes: { '18': { value: null, tax: input.prior_carry } },
          },
  });
}

const base: CalculatorInput = {
  form: 'JO_GST',
  sales: { net: '2945.0000', tax: '471.2000' },
  configured_rates: [16, 10, 4],
  purchases: [],
  prior_carry: null,
  manual: {},
};

/* old calculator and engine must agree on every figure the old one produced from a source */
function sameFigures(input: CalculatorInput): void {
  const old = calculateReturn(input);
  const now = evaluateReturn(
    JO_GST_TEMPLATE,
    factsFromOld(input),
    input.manual,
  );

  expect(now.net_payable).toBe(old.net_payable);

  for (const ob of old.boxes) {
    const nb = box(now, ob.key);

    for (const col of ['value', 'tax'] as const) {
      const o = ob[col];

      if (!o || o.source === 'needs_input') continue;

      expect(`${ob.key}.${col}=${nb[col]?.amount ?? 'null'}`).toBe(
        `${ob.key}.${col}=${o.amount ?? 'null'}`,
      );
    }
  }
}

describe('template engine: JO_GST agrees with the original calculator', () => {
  it('sales implied from the ledger totals', () => {
    sameFigures({ ...base, manual: MANUAL });
  });

  it('a 15% rate goes to the other-rates column', () => {
    sameFigures({
      ...base,
      sales: { net: '100', tax: '15' },
      configured_rates: [15],
      manual: MANUAL,
    });
  });

  it('purchases, a supplier return and box 14', () => {
    sameFigures({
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
        doc({ document_id: 'u', review_status: 'unreviewed' }),
      ],
    });
  });

  it('a credit carried to the next period', () => {
    sameFigures({
      ...base,
      sales: { net: '0', tax: '0' },
      manual: MANUAL,
      purchases: [doc()],
    });
  });

  it('the output ledger by rate', () => {
    sameFigures({
      ...base,
      sales: { net: '1600', tax: '182' },
      configured_rates: [16, 4, 2],
      output_ledger: ledger(),
      manual: MANUAL,
    });
  });

  it('typed figures override the ledger and the 6.xx split goes manual as a group', () => {
    sameFigures({
      ...base,
      sales: { net: '1600', tax: '182' },
      configured_rates: [16, 4, 2],
      output_ledger: ledger(),
      manual: {
        ...MANUAL,
        '7': { value: '50' },
        '6.16': { value: '1', tax: '0.16' },
      },
    });
  });

  it('completeness: unreviewed purchases and unknown sales lines block, a typed set completes', () => {
    const input: CalculatorInput = {
      ...base,
      sales: { net: '1600', tax: '182' },
      configured_rates: [16, 4, 2],
      output_ledger: ledger(),
      manual: MANUAL,
    };

    expect(calculateReturn(input).complete).toBe(true);
    expect(
      evaluateReturn(JO_GST_TEMPLATE, factsFromOld(input), MANUAL).complete,
    ).toBe(true);
    expect(
      evaluateReturn(
        JO_GST_TEMPLATE,
        factsFromOld({
          ...input,
          purchases: [doc({ review_status: 'unreviewed' })],
        }),
        MANUAL,
      ).complete,
    ).toBe(false);

    const facts = factsFromOld(input);

    facts.sales.lines.push(
      line({
        report_class: 'unknown',
        treatment: 'unknown',
        net: '10',
        base: '10',
        tax: '1.6',
      }),
    );
    expect(evaluateReturn(JO_GST_TEMPLATE, facts, MANUAL).complete).toBe(false);
    expect(codes(evaluateReturn(JO_GST_TEMPLATE, facts, MANUAL))).toContain(
      'SALES_LINES_WITHOUT_TAX_GROUP',
    );
  });
});

describe('template engine: data sources of JO_GST', () => {
  it('has a system source for every box: nothing needs input on a fresh book', () => {
    const r = evaluateReturn(JO_GST_TEMPLATE, emptyFacts(), {});

    expect(r.missing).toEqual([]);
    expect(r.complete).toBe(true);
    expect(box(r, '1').tax?.source).toBe('ledger');
    expect(box(r, '12').tax?.source).toBe('documents');
    expect(box(r, '16').tax?.source).toBe('defaulted');
    expect(r.net_payable).toBe('0.0000');
  });

  it('splits sales by rate, and zero-rated / export / non-taxable / exempt by the group class', () => {
    const facts = emptyFacts({
      sales: {
        available: true,
        documents: 6,
        gl_net_sales: '0',
        gl_output_tax: '0',
        lines: [
          line({ rate: '16.0000', base: '1000', net: '1000', tax: '160' }),
          line({ rate: '4.0000', base: '500', net: '500', tax: '20' }),
          line({ rate: '2.0000', base: '100', net: '100', tax: '2' }),
          line({
            treatment: 'zero_rated',
            report_class: 'zero_rated',
            rate: '0.0000',
            net: '300',
            base: '300',
            tax: '0',
          }),
          line({
            treatment: 'zero_rated',
            report_class: 'export',
            rate: '0.0000',
            net: '800',
            base: '800',
            tax: '0',
          }),
          line({
            treatment: 'exempt',
            report_class: 'non_taxable',
            rate: '0.0000',
            net: '50',
            base: '50',
            tax: '0',
          }),
          line({
            treatment: 'exempt',
            report_class: 'exempt',
            rate: '0.0000',
            net: '200',
            base: '200',
            tax: '0',
          }),
        ],
      },
    });
    const r = evaluateReturn(JO_GST_TEMPLATE, facts, {});

    expect(box(r, '6.16').value?.amount).toBe('1000.0000');
    expect(box(r, '6.4').tax?.amount).toBe('20.0000');
    expect(box(r, '6.x').rates).toEqual([
      { rate: '2.0000', value: '100.0000', tax: '2.0000' },
    ]);
    expect(box(r, '6').tax?.amount).toBe('182.0000');
    expect(box(r, '7').value?.amount).toBe('300.0000');
    expect(box(r, '8').value?.amount).toBe('800.0000');
    expect(box(r, '9').value?.amount).toBe('50.0000');
    expect(box(r, '10').value?.amount).toBe('200.0000');
    /* box 11: 0 input tax apportioned, formula source */
    expect(box(r, '11').tax?.source).toBe('formula');
    expect(codes(r)).not.toContain('ZERO_RATED_MAY_INCLUDE_EXPORTS');
  });

  it('apportions the input tax to exempt sales in box 11, and a typed figure overrides it', () => {
    const facts = emptyFacts({
      sales: {
        available: true,
        documents: 2,
        gl_net_sales: '0',
        gl_output_tax: '0',
        lines: [
          line({ base: '800', net: '800', tax: '128' }),
          line({
            treatment: 'exempt',
            report_class: 'exempt',
            rate: '0.0000',
            net: '200',
            base: '200',
            tax: '0',
          }),
        ],
      },
      purchases: [doc({ net_amount: '500', tax_amount: '80' })],
    });
    const r = evaluateReturn(JO_GST_TEMPLATE, facts, {});

    /* 80 × 200 / (800 + 0 + 0 + 200) = 16 */
    expect(box(r, '11').tax?.amount).toBe('16.0000');
    expect(box(r, '14').tax?.amount).toBe('64.0000');
    expect(
      box(evaluateReturn(JO_GST_TEMPLATE, facts, { '11': { tax: '5' } }), '11')
        .tax,
    ).toEqual({ amount: '5.0000', source: 'manual' });
  });

  it('customs declarations fill boxes 3, 4 and 5; deferred imports leave box 3; unreviewed ones block', () => {
    const cl = (o: Partial<CustomsLineFact> = {}): CustomsLineFact => ({
      declaration_id: 'c1',
      declaration_no: 'C-1',
      declaration_type: 'import',
      line_id: 'l1',
      treatment: 'standard',
      tax_rate: '16.0000',
      value: '1000',
      tax: '160',
      deferred: false,
      review_status: 'eligible',
      special_group_code: null,
      special_tax: '0',
      ...o,
    });
    const facts = emptyFacts({
      customs: [
        cl(),
        cl({
          line_id: 'l2',
          declaration_id: 'c2',
          tax_rate: '4.0000',
          value: '200',
          tax: '8',
        }),
        cl({
          line_id: 'l3',
          declaration_id: 'c3',
          deferred: true,
          value: '500',
          tax: '80',
        }),
        cl({
          line_id: 'l4',
          declaration_id: 'c4',
          treatment: 'zero_rated',
          tax_rate: '0.0000',
          value: '70',
          tax: '0',
        }),
        cl({
          line_id: 'l5',
          declaration_id: 'c5',
          treatment: 'exempt',
          tax_rate: '0.0000',
          value: '30',
          tax: '0',
        }),
        cl({
          line_id: 'l6',
          declaration_id: 'c6',
          declaration_type: 'imported_service',
          value: '100',
          tax: '16',
        }),
      ],
      purchases: [
        doc({
          treatment: 'exempt',
          tax_rate: '0',
          net_amount: '25',
          tax_amount: '0',
        }),
      ],
    });
    const r = evaluateReturn(JO_GST_TEMPLATE, facts, {});

    expect(box(r, '3.16').value?.amount).toBe('1000.0000');
    expect(box(r, '3.16').tax?.amount).toBe('160.0000');
    expect(box(r, '3.4').tax?.amount).toBe('8.0000');
    expect(box(r, '3.0').value?.amount).toBe('70.0000');
    expect(box(r, '3.S').tax?.amount).toBe('16.0000');
    expect(box(r, '3').tax?.amount).toBe('184.0000');
    expect(box(r, '3').value?.amount).toBe('1370.0000');
    expect(box(r, '4').value?.amount).toBe('500.0000');
    expect(box(r, '5').value?.amount).toBe('55.0000');
    expect(box(r, '3.16').value?.source).toBe('documents');
    expect(r.complete).toBe(true);

    const pending = emptyFacts({
      customs: [cl({ review_status: 'unreviewed' })],
    });
    const blocked = evaluateReturn(JO_GST_TEMPLATE, pending, {});

    expect(blocked.complete).toBe(false);
    expect(codes(blocked)).toContain('CUSTOMS_DOCUMENTS_NOT_REVIEWED');
    expect(box(blocked, '3.16').tax?.amount).toBe('0.0000');
  });

  it('adjustments from the register, carried balance from the previous return, GL opening credit for the first one', () => {
    const withPrior = evaluateReturn(
      JO_GST_TEMPLATE,
      emptyFacts({
        prior: {
          return_id: 'p',
          period_to: '2025-12-31',
          boxes: { '18': { value: null, tax: '33.5' } },
        },
        adjustments: { registrant: '4', department: '1.5', count: 2 },
      }),
      {},
    );

    expect(box(withPrior, '1').tax).toEqual({
      amount: '33.5000',
      source: 'prior_return',
    });
    expect(box(withPrior, '12').tax?.amount).toBe('4.0000');
    expect(box(withPrior, '13').tax?.amount).toBe('1.5000');
    /* (0 + 0 + 1.5) − (33.5 + 0 + 0 + 4) = −36 : a credit */
    expect(box(withPrior, '15').tax?.amount).toBe('36.0000');
    expect(box(withPrior, '18').tax?.amount).toBe('36.0000');

    const first = evaluateReturn(
      JO_GST_TEMPLATE,
      emptyFacts({
        gl: {
          vat_accounts_mapped: true,
          net_sales: '0',
          output_tax: '0',
          input_tax: '0',
          opening_balance: '-12',
        },
      }),
      {},
    );

    expect(box(first, '1').tax).toEqual({
      amount: '12.0000',
      source: 'ledger',
    });
    expect(codes(first)).toContain('CARRY_FROM_LEDGER_OPENING');
  });

  it('refund requested above the credit blocks completion', () => {
    const r = evaluateReturn(
      JO_GST_TEMPLATE,
      emptyFacts({ purchases: [doc()] }),
      { '16': { tax: '30' } },
    );

    expect(box(r, '15').tax?.amount).toBe('16.0000');
    expect(box(r, '18').tax?.amount).toBe('-14.0000');
    expect(r.complete).toBe(false);
    expect(codes(r)).toContain('REFUND_EXCEEDS_CREDIT');
  });

  it('unknown split with no documents asks for the sales boxes by hand', () => {
    const r = evaluateReturn(
      JO_GST_TEMPLATE,
      emptyFacts({
        sales: {
          available: true,
          documents: 0,
          lines: [],
          gl_net_sales: '1000',
          gl_output_tax: '137',
        },
      }),
      {},
    );

    expect(box(r, '6.16').value?.source).toBe('needs_input');
    expect(r.complete).toBe(false);
    expect(codes(r)).toContain('SALES_RATE_SPLIT_UNKNOWN');
  });
});

describe('template engine: JO_SPECIAL', () => {
  const sp = (o: Partial<SpecialLineFact> = {}): SpecialLineFact => ({
    origin: 'sale',
    document_type: 'pos_invoice',
    document_id: 's1',
    special_group_code: 'TOBACCO',
    treatment: 'standard',
    report_class: 'standard',
    value: '1000',
    tax: '100',
    tax_estimated: true,
    review_status: 'n/a',
    ...o,
  });

  it('computes the special-tax return from tagged goods', () => {
    const facts = emptyFacts({
      special: [
        sp(),
        sp({
          origin: 'purchase',
          document_id: 'p1',
          value: '600',
          tax: '60',
          review_status: 'eligible',
        }),
        sp({
          origin: 'purchase',
          document_id: 'p2',
          value: '100',
          tax: '10',
          review_status: 'unreviewed',
        }),
        sp({
          origin: 'import',
          document_id: 'c1',
          value: '200',
          tax: '20',
          review_status: 'eligible',
        }),
        sp({
          report_class: 'zero_rated',
          treatment: 'zero_rated',
          value: '40',
          tax: '0',
        }),
        sp({
          report_class: 'export',
          treatment: 'zero_rated',
          value: '50',
          tax: '0',
        }),
        sp({
          report_class: 'exempt',
          treatment: 'exempt',
          value: '75',
          tax: '0',
        }),
        sp({
          origin: 'purchase',
          document_id: 'p3',
          treatment: 'exempt',
          value: '15',
          tax: '0',
          review_status: 'eligible',
        }),
      ],
    });
    const r = evaluateReturn(JO_SPECIAL_TEMPLATE, facts, {});

    expect(box(r, '5').value?.amount).toBe('1000.0000');
    expect(box(r, '5').tax?.amount).toBe('100.0000');
    expect(box(r, '2').tax?.amount).toBe('60.0000');
    expect(box(r, '3').tax?.amount).toBe('20.0000');
    expect(box(r, '4').value?.amount).toBe('15.0000');
    expect(box(r, '6').value?.amount).toBe('40.0000');
    expect(box(r, '7').value?.amount).toBe('50.0000');
    expect(box(r, '8').value?.amount).toBe('75.0000');
    /* 9: (60 + 20) × 75 / (1000 + 40 + 50 + 75) = 5.1502 */
    expect(box(r, '9').tax?.amount).toBe('5.1502');
    /* 12: (100 + 5.1502 + 0) − (0 + 60 + 20 + 0) = 25.1502 */
    expect(box(r, '12').tax?.amount).toBe('25.1502');
    expect(box(r, '13').tax?.amount).toBe('0.0000');
    expect(box(r, '15').tax?.amount).toBe('0.0000');
    expect(r.net_payable).toBe('25.1502');
    /* the unreviewed purchase blocks, the estimate is flagged */
    expect(r.complete).toBe(false);
    expect(codes(r)).toContain('SPECIAL_TAX_DOCUMENTS_NOT_REVIEWED');
    expect(codes(r)).toContain('SPECIAL_TAX_ESTIMATED_FROM_RATES');
  });

  it('is complete and zero when no goods are tagged', () => {
    const r = evaluateReturn(JO_SPECIAL_TEMPLATE, emptyFacts(), {});

    expect(r.complete).toBe(true);
    expect(box(r, '1').tax).toEqual({ amount: '0.0000', source: 'defaulted' });
    expect(codes(r)).toContain('CARRY_DEFAULTED_FIRST_RETURN');
  });
});

describe('template engine: generic VAT and the validator', () => {
  it('computes a single-rate VAT return from the same sources', () => {
    const facts = emptyFacts({
      sales: {
        available: true,
        documents: 1,
        gl_net_sales: '0',
        gl_output_tax: '0',
        lines: [
          line({ rate: '15.0000', base: '1000', net: '1000', tax: '150' }),
        ],
      },
      purchases: [
        doc({ tax_rate: '15.0000', net_amount: '400', tax_amount: '60' }),
      ],
    });
    const r = evaluateReturn(GENERIC_VAT_TEMPLATE, facts, {});

    expect(box(r, '1').tax?.amount).toBe('150.0000');
    expect(box(r, '6').tax?.amount).toBe('60.0000');
    expect(box(r, '12').tax?.amount).toBe('90.0000');
    expect(r.net_payable).toBe('90.0000');
    expect(r.complete).toBe(true);
  });

  it('the shipped templates validate without errors', () => {
    for (const t of [
      JO_GST_TEMPLATE,
      JO_SPECIAL_TEMPLATE,
      GENERIC_VAT_TEMPLATE,
    ]) {
      const issues = validateTemplate(t).filter((i) => i.severity === 'error');

      expect(issues).toEqual([]);
    }
  });

  it('the validator finds circular references, unknown boxes, double-claimed rates and bad sources', () => {
    const t: TemplateDef = JSON.parse(
      JSON.stringify(GENERIC_VAT_TEMPLATE),
    ) as TemplateDef;
    const b = (key: string) => t.boxes.find((x) => x.key === key)!;

    b('12').tax = { kind: 'formula', expr: 'T("13") + 1' };
    b('13').tax = { kind: 'formula', expr: 'T("12") + 1' };
    b('14').tax = { kind: 'formula', expr: 'T("99")' };
    b('2').value = {
      kind: 'data',
      source: 'sales.taxable',
      params: { rates: [16] },
    };
    b('1').value = {
      kind: 'data',
      source: 'sales.taxable',
      params: { rates: [16] },
    };
    b('3').value = { kind: 'data', source: 'sales.nonsense' as never };
    b('4').value = {
      kind: 'data',
      source: 'sales.exempt',
      params: { rates: 'all' },
    };

    const found = validateTemplate(t).map((i) => i.code);

    expect(found).toContain('CIRCULAR_REFERENCE');
    expect(found).toContain('UNKNOWN_REFERENCE');
    expect(found).toContain('RATE_CLAIMED_TWICE');
    expect(found).toContain('UNKNOWN_SOURCE');
    expect(found).toContain('SOURCE_NO_RATES');
  });
});
