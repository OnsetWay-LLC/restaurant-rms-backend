import {
  classifyCashAccount,
  methodAccountMismatch,
} from './cash-method-rules';

describe('cash method rules', () => {
  it('classifies by the code prefix', () => {
    expect(classifyCashAccount('1101002')).toBe('cash');
    expect(classifyCashAccount('1102001')).toBe('bank');
    expect(classifyCashAccount('1103001')).toBe('clearing');
    expect(classifyCashAccount('1201002')).toBe('other');
  });

  it('cash only through a cash box', () => {
    expect(methodAccountMismatch('cash', '1101001', 'payment')).toBeNull();
    expect(methodAccountMismatch('cash', '1102001', 'payment')).not.toBeNull();
  });

  it('a payment by transfer / cheque / card / wallet only through a bank', () => {
    for (const method of [
      'bank_transfer',
      'cheque',
      'card',
      'wallet',
    ] as const) {
      expect(methodAccountMismatch(method, '1102001', 'payment')).toBeNull();
      expect(
        methodAccountMismatch(method, '1101001', 'payment'),
      ).not.toBeNull();
      expect(
        methodAccountMismatch(method, '1103001', 'payment'),
      ).not.toBeNull();
    }
  });

  it('a receipt by card may land in a collection account', () => {
    expect(methodAccountMismatch('card', '1103001', 'receipt')).toBeNull();
    expect(methodAccountMismatch('card', '1101001', 'receipt')).not.toBeNull();
  });

  it('no method or an unclassified account is not checked', () => {
    expect(methodAccountMismatch(undefined, '1101001', 'payment')).toBeNull();
    expect(methodAccountMismatch('card', '1201002', 'payment')).toBeNull();
  });
});
