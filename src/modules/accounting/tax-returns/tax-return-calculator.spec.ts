import { calculateReturn } from './tax-return-calculator';
import type {
  CalculatorInput,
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
