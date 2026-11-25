import { computeIncomeTax } from './income-tax-calc';

const base = {
  adjustments: [],
  loss_carried_forward: '0',
  advance_payments: '0',
  national_contribution_rate: null,
};

describe('computeIncomeTax', () => {
  it('profit × rate', () => {
    const result = computeIncomeTax({
      ...base,
      accounting_profit: '10000',
      income_tax_rate: '20',
    });

    expect(result.taxable_profit).toBe('10000.0000');
    expect(result.income_tax).toBe('2000.0000');
    expect(result.total_tax).toBe('2000.0000');
    expect(result.net_payable).toBe('2000.0000');
  });

  it('add-backs and deductions change the taxable profit', () => {
    const result = computeIncomeTax({
      ...base,
      accounting_profit: '10000',
      income_tax_rate: '20',
      adjustments: [
        { kind: 'add_back', label: 'fines', amount: '500' },
        { kind: 'deduction', label: 'exempt income', amount: '1500' },
      ],
    });

    expect(result.additions_total).toBe('500.0000');
    expect(result.deductions_total).toBe('1500.0000');
    expect(result.taxable_profit).toBe('9000.0000');
    expect(result.income_tax).toBe('1800.0000');
  });

  it('a loss brought forward is used up to the profit', () => {
    const result = computeIncomeTax({
      ...base,
      accounting_profit: '4000',
      income_tax_rate: '20',
      loss_carried_forward: '1000',
    });

    expect(result.loss_used).toBe('1000.0000');
    expect(result.taxable_profit).toBe('3000.0000');
    expect(result.loss_to_carry).toBe('0.0000');

    const big = computeIncomeTax({
      ...base,
      accounting_profit: '4000',
      income_tax_rate: '20',
      loss_carried_forward: '9000',
    });

    expect(big.taxable_profit).toBe('0.0000');
    expect(big.loss_to_carry).toBe('5000.0000');
    expect(big.total_tax).toBe('0.0000');
  });

  it('a loss makes no tax and is carried on', () => {
    const result = computeIncomeTax({
      ...base,
      accounting_profit: '-2500',
      income_tax_rate: '20',
      loss_carried_forward: '100',
    });

    expect(result.taxable_profit).toBe('0.0000');
    expect(result.loss_for_year).toBe('2500.0000');
    expect(result.loss_to_carry).toBe('2600.0000');
    expect(result.total_tax).toBe('0.0000');
  });

  it('contribution and advance payments', () => {
    const result = computeIncomeTax({
      ...base,
      accounting_profit: '10000',
      income_tax_rate: '20',
      national_contribution_rate: '1',
      advance_payments: '500',
    });

    expect(result.national_contribution).toBe('100.0000');
    expect(result.total_tax).toBe('2100.0000');
    expect(result.net_payable).toBe('1600.0000');

    const credit = computeIncomeTax({
      ...base,
      accounting_profit: '1000',
      income_tax_rate: '20',
      advance_payments: '300',
    });

    expect(credit.net_payable).toBe('-100.0000');
  });
});
