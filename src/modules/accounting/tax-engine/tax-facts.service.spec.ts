import { JO_GST_TEMPLATE, JO_SPECIAL_TEMPLATE } from './tax-template.defaults';
import { TaxFactsService } from './tax-facts.service';
import type { OutputLedgerFigures } from '../tax-returns/tax-return.types';
import type { ClassifiedOutputLine } from '../tax-ledger/output-tax-ledger.types';

/* the facts builder with fake repositories: class mapping, special tax, source selection */

const user = {} as never;
const figures: OutputLedgerFigures = {
  documents: 3,
  by_rate: [],
  zero_rated: '0',
  exempt: '0',
  unknown: { value: '0', tax: '0', lines: 0 },
  tax_on_non_taxable: '0',
  report_tax: '0',
  gl_output_vat: '0',
  difference: '0',
  documents_rounding: '0',
  other_gl_movements: '0',
  reconciliation_status: 'reconciled',
};

function line(over: Partial<ClassifiedOutputLine>): ClassifiedOutputLine {
  return {
    document_type: 'pos_invoice',
    document_id: 'd1',
    document_number: '1',
    document_date: '2026-03-10',
    journal_entry_id: null,
    branch_id: 'b',
    party_name: null,
    tax_group_code: 'STD',
    tax_treatment: 'standard',
    tax_rate: '16',
    net_amount: '100',
    service_charge_amount: '0',
    tax_amount: '16',
    exempted_by_decision: false,
    gl_tax: null,
    item_id: null,
    quantity: null,
    treatment: 'standard',
    rate: '16.0000',
    base: '100.0000',
    ...over,
  };
}

function service(
  lines: ClassifiedOutputLine[],
  calls: string[],
): TaxFactsService {
  const engineRepo = {
    branchCountry: () => Promise.resolve('JO'),
    listReturnClasses: () =>
      Promise.resolve([
        {
          tax_group_code: 'EXP',
          return_class: 'export',
          note: null,
          updated_at: new Date(),
        },
      ]),
    customsFacts: () => {
      calls.push('customs');

      return Promise.resolve([
        {
          declaration_id: 'c1',
          declaration_no: 'D1',
          declaration_type: 'import',
          line_id: 'l1',
          treatment: 'standard',
          tax_rate: '16',
          value: '1000',
          tax: '160',
          deferred: false,
          review_status: 'eligible',
          special_group_code: 'SOFT',
          special_tax: '50',
        },
      ]);
    },
    adjustmentTotals: () =>
      Promise.resolve({ registrant: '5', department: '0', count: 1 }),
    priorFact: () => Promise.resolve(null),
    specialRatesOn: () => {
      calls.push('rates');

      return Promise.resolve(
        new Map([
          [
            'g1',
            {
              group_id: 'g1',
              code: 'SOFT',
              calc_method: 'ad_valorem',
              rate: '10',
            },
          ],
          [
            'g2',
            { group_id: 'g2', code: 'TOB', calc_method: 'specific', rate: '2' },
          ],
        ]),
      );
    },
    tagMap: () =>
      Promise.resolve(
        new Map([
          ['item-a', 'g1'],
          ['item-b', 'g2'],
        ]),
      ),
    groupCodes: () =>
      Promise.resolve(
        new Map([
          ['g1', 'SOFT'],
          ['g2', 'TOB'],
        ]),
      ),
    specialPurchaseLines: () => {
      calls.push('specialPurchases');

      return Promise.resolve([
        {
          document_id: 'p1',
          treatment: 'standard',
          review_status: 'unreviewed',
          net_amount: '500',
          qty: '5',
          special_group_id: 'g1',
        },
      ]);
    },
  };
  const returnsRepo = {
    configuredRates: () => Promise.resolve([16]),
    purchaseLines: () => {
      calls.push('purchases');

      return Promise.resolve([]);
    },
  };
  const statements = {
    getTaxReturn: () =>
      Promise.resolve({
        from: '2026-03-01',
        to: '2026-04-30',
        net_sales: '1000',
        vat_accounts_mapped: true,
        opening_balance: '-20',
        output_vat: { net: '160' },
        input_vat: { net: '40' },
      }),
  };
  const outputLedger = {
    forReturnWithLines: () => Promise.resolve({ figures, lines }),
  };

  return new TaxFactsService(
    engineRepo as never,
    returnsRepo as never,
    statements as never,
    outputLedger as never,
  );
}

describe('TaxFactsService', () => {
  it('maps zero-rated groups to the export class and keeps the signed amounts', async () => {
    const calls: string[] = [];
    const svc = service(
      [
        line({}),
        line({
          document_id: 'd2',
          tax_group_code: 'EXP',
          treatment: 'zero_rated',
          tax_amount: '0',
          tax_rate: '0',
          rate: '0.0000',
        }),
        line({
          document_id: 'd3',
          tax_group_code: 'Z',
          treatment: 'zero_rated',
          tax_amount: '0',
          rate: '0.0000',
        }),
        line({ document_id: 'd4', tax_group_code: null, treatment: 'unknown' }),
      ],
      calls,
    );
    const facts = await svc.build(
      JO_GST_TEMPLATE,
      'book',
      { from: '2026-03-01', to: '2026-04-30' },
      user,
    );

    expect(facts.sales.lines.map((l) => l.report_class)).toEqual([
      'standard',
      'export',
      'zero_rated',
      'unknown',
    ]);
    expect(facts.sales.documents).toBe(3);
    expect(facts.sales.gl_output_tax).toBe('160');
    expect(facts.gl.opening_balance).toBe('-20');
    expect(facts.adjustments.registrant).toBe('5');
    expect(facts.configured_rates).toEqual([16]);
  });

  it('reads only the sources the template uses', async () => {
    const calls: string[] = [];
    const svc = service([line({})], calls);

    await svc.build(
      JO_GST_TEMPLATE,
      'book',
      { from: '2026-03-01', to: '2026-04-30' },
      user,
    );

    expect(calls).toContain('purchases');
    expect(calls).toContain('customs');
    expect(calls).not.toContain('rates');
    expect(calls).not.toContain('specialPurchases');
  });

  it('builds special-tax lines: purchases, imports and sales of tagged items', async () => {
    const calls: string[] = [];
    const svc = service(
      [
        line({ item_id: 'item-a', net_amount: '200', document_id: 's1' }),
        line({
          item_id: 'item-b',
          net_amount: '50',
          quantity: '4',
          document_id: 's2',
        }),
        line({ item_id: 'item-x', document_id: 's3' }),
      ],
      calls,
    );
    const facts = await svc.build(
      JO_SPECIAL_TEMPLATE,
      'book',
      { from: '2026-03-01', to: '2026-03-31' },
      user,
    );
    const by = (origin: string): typeof facts.special =>
      facts.special.filter((l) => l.origin === origin);

    expect(by('purchase')).toHaveLength(1);
    expect(by('purchase')[0].tax).toBe('50.0000');
    expect(by('purchase')[0].review_status).toBe('unreviewed');
    expect(by('purchase')[0].tax_estimated).toBe(true);
    expect(by('import')).toHaveLength(1);
    expect(by('import')[0].tax).toBe('50');
    expect(by('import')[0].tax_estimated).toBe(false);
    expect(by('sale')).toHaveLength(2);
    expect(by('sale').find((l) => l.special_group_code === 'SOFT')?.tax).toBe(
      '20.0000',
    );
    expect(by('sale').find((l) => l.special_group_code === 'TOB')?.tax).toBe(
      '8.0000',
    );
  });
});
