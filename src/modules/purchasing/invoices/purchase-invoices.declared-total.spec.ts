import { checkDeclaredTotal } from './purchase-invoices.service';

describe('checkDeclaredTotal', () => {
  it('is within when equal', () => {
    expect(checkDeclaredTotal('100', '100', '0', '0').within).toBe(true);
  });

  it('is within the percentage tolerance', () => {
    const r = checkDeclaredTotal('101', '100', '2', '0');

    expect(r.within).toBe(true);
    expect(r.difference).toBe('1.0000');
  });

  it('is within the fixed amount tolerance', () => {
    expect(checkDeclaredTotal('100.4', '100', '0', '0.5').within).toBe(true);
  });

  it('is outside both', () => {
    const r = checkDeclaredTotal('110', '100', '2', '1');

    expect(r.within).toBe(false);
    expect(r.difference).toBe('10.0000');
  });
});
