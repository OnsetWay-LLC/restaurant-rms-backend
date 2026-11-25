import Decimal from 'decimal.js';

import { engineLineToNeutral } from './engine-lines';
import {
  adjustmentLine,
  cumulativeCheck,
  proportionalShares,
  refundRatio,
  snapRate,
} from './refund-shares';
import type { SaleLineFigures } from './refund-shares';

/* a 34.800 sale: two 16 % lines (net 10 + 20, tax 1.6 + 3.2) */
const SALE: SaleLineFigures[] = [
  {
    id: 'a',
    quantity: '1',
    net: '10.0000',
    tax: '1.6000',
    service_charge: '0.0000',
  },
  {
    id: 'b',
    quantity: '2',
    net: '20.0000',
    tax: '3.2000',
    service_charge: '0.0000',
  },
];

/* the same sale with a 10 % service charge that carries tax: net 10 + 20, charge 1 + 2, tax 1.76 + 3.52 */
const SALE_WITH_CHARGE: SaleLineFigures[] = [
  {
    id: 'a',
    quantity: '1',
    net: '10.0000',
    tax: '1.7600',
    service_charge: '1.0000',
  },
  {
    id: 'b',
    quantity: '2',
    net: '20.0000',
    tax: '3.5200',
    service_charge: '2.0000',
  },
];

function total(shares: ReturnType<typeof proportionalShares>): Decimal {
  return shares.reduce(
    (s, x) => s.plus(x.net).plus(x.tax).plus(x.charge),
    new Decimal(0),
  );
}

describe('refund by amount without lines (proportional shares)', () => {
  it('splits half of the sale exactly in half, tax included', () => {
    const shares = proportionalShares(SALE, '17.4', '34.8');

    expect(shares[0].net).toBe('5.0000');
    expect(shares[0].tax).toBe('0.8000');
    expect(shares[1].net).toBe('10.0000');
    expect(shares[1].tax).toBe('1.6000');
    expect(shares[1].quantity).toBe('1.0000');
  });

  it('always adds up to the refund amount (rounding goes on the biggest share)', () => {
    for (const amount of ['10', '3.333', '0.5', '29.999', '34.8']) {
      const shares = proportionalShares(SALE_WITH_CHARGE, amount, '38.28');

      expect(total(shares).toFixed(4)).toBe(new Decimal(amount).toFixed(4));
    }
  });

  it('a full amount refund returns every line complete', () => {
    const shares = proportionalShares(SALE_WITH_CHARGE, '38.28', '38.28');

    expect(shares[0].net).toBe('10.0000');
    expect(shares[1].charge).toBe('2.0000');
    expect(shares[1].quantity).toBe('2.0000');
  });

  it('never refunds more than the sale (ratio is capped at 1)', () => {
    expect(refundRatio('50', '34.8').toFixed(4)).toBe('1.0000');
    expect(refundRatio('-1', '34.8').toFixed(4)).toBe('0.0000');
    expect(refundRatio('5', '0').toFixed(4)).toBe('0.0000');
  });

  it('keeps the service charge and its tax in the share (two tax categories stay apart)', () => {
    const shares = proportionalShares(SALE_WITH_CHARGE, '19.14', '38.28');
    const first = engineLineToNeutral(
      {
        name: 'Burger',
        quantity: '1',
        unit_price: '10',
        discount_amount: '0',
        gross_amount: '10',
        net_amount: '10.0000',
        exempted_tax_amount: '0',
        tax_treatment: 'standard',
        rate: '16',
      },
      {
        quantity: shares[0].quantity,
        net: shares[0].net,
        tax: shares[0].tax,
        service_charge: shares[0].charge,
      },
      'PCE',
    );

    expect(first.line.source_net_amount).toBe('5.0000');
    expect(first.service?.amount.toFixed(4)).toBe('0.5000');
    /* item tax 0.8 + charge tax 0.08 = the 0.88 share */
    expect(
      new Decimal(first.line.source_tax_amount)
        .plus(first.service?.tax ?? 0)
        .toFixed(4),
    ).toBe('0.8800');
  });
});

describe('refund adjustment line (last resort)', () => {
  it('one line, net + tax = the refund, rate snapped to the whole percent', () => {
    const line = adjustmentLine({
      lineNo: 1,
      label: 'Refund adjustment',
      unitCode: 'PCE',
      net: '8.6207',
      tax: '1.3793',
    });

    expect(line.tax_category).toBe('standard');
    expect(line.tax_rate).toBe('16.0000');
    expect(line.quantity).toBe('1.0000');
    expect(line.source_net_amount).toBe('8.6207');
    expect(line.source_tax_amount).toBe('1.3793');
  });

  it('a refund without tax is exempt', () => {
    const line = adjustmentLine({
      lineNo: 1,
      label: 'Refund adjustment',
      unitCode: 'PCE',
      net: '5.0000',
      tax: '0',
    });

    expect(line.tax_category).toBe('exempt');
    expect(line.tax_rate).toBe('0');
  });

  it('keeps an odd rate when it is not near a whole percent', () => {
    expect(snapRate(new Decimal('5.5'))).toBe('5.5000');
    expect(snapRate(new Decimal('15.9'))).toBe('16.0000');
  });
});

describe('several partial refunds of one invoice (cumulative)', () => {
  it('accepts credit notes while the sum stays within the invoice', () => {
    expect(cumulativeCheck('34.8', '0', '10', '0.05').ok).toBe(true);
    expect(cumulativeCheck('34.8', '10', '10', '0.05').ok).toBe(true);
    expect(cumulativeCheck('34.8', '20', '14.8', '0.05').ok).toBe(true);
  });

  it('tolerates only the authority rounding', () => {
    expect(cumulativeCheck('34.8', '20', '14.84', '0.05').ok).toBe(true);
    expect(cumulativeCheck('34.8', '20', '14.9', '0.05').ok).toBe(false);
  });

  it('says how much is still creditable', () => {
    const result = cumulativeCheck('34.8', '30', '10', '0.05');

    expect(result.ok).toBe(false);
    expect(result.remaining).toBe('4.8000');
  });

  it('a fully credited invoice has nothing left', () => {
    expect(cumulativeCheck('34.8', '34.8', '0.01', '0.05').ok).toBe(true);
    expect(cumulativeCheck('34.8', '34.8', '1', '0.05').remaining).toBe(
      '0.0000',
    );
  });
});
