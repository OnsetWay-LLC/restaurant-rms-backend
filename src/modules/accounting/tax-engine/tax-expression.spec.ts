import Decimal from 'decimal.js';

import {
  collectRefs,
  evaluateSource,
  ExpressionError,
  parseExpression,
} from './tax-expression';
import type { EvalContext } from './tax-expression';

const boxes: Record<string, { value: string; tax: string }> = {
  '6': { value: '1000', tax: '160' },
  '2': { value: '400', tax: '64' },
  '1': { value: '0', tax: '10' },
};

const ctx: EvalContext = {
  value: (key) => new Decimal(boxes[key]?.value ?? '0'),
  tax: (key) => new Decimal(boxes[key]?.tax ?? '0'),
};

const run = (src: string): string => evaluateSource(src, ctx).toFixed(4);

const codeOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (error) {
    return error instanceof ExpressionError ? error.code : 'OTHER';
  }

  return 'NONE';
};

describe('tax expressions', () => {
  it('does arithmetic with the usual precedence', () => {
    expect(run('1 + 2 * 3')).toBe('7.0000');
    expect(run('(1 + 2) * 3')).toBe('9.0000');
    expect(run('10 / 4')).toBe('2.5000');
    expect(run('-3 + 5')).toBe('2.0000');
    expect(run('2 - -2')).toBe('4.0000');
  });

  it('reads box figures', () => {
    expect(run('T("6") - T("2") - T("1")')).toBe('86.0000');
    expect(run('V("6") * 2')).toBe('2000.0000');
    expect(run('SUMT("6","2")')).toBe('224.0000');
    expect(run('SUMV("6","2","nope")')).toBe('1400.0000');
  });

  it('has POS, NEG, MAX, MIN, ABS, ROUND, IF', () => {
    expect(run('POS(T("2") - T("6"))')).toBe('0.0000');
    expect(run('NEG(T("2") - T("6"))')).toBe('96.0000');
    expect(run('MAX(1, 5, 3)')).toBe('5.0000');
    expect(run('MIN(4, 2)')).toBe('2.0000');
    expect(run('ABS(-7.5)')).toBe('7.5000');
    expect(run('ROUND(2.34567, 2)')).toBe('2.3500');
    expect(run('IF(1 > 2, 10, 20)')).toBe('20.0000');
  });

  it('compares and combines conditions', () => {
    expect(run('1 < 2 && 2 < 3')).toBe('1.0000');
    expect(run('1 > 2 || 2 > 3')).toBe('0.0000');
    expect(run('!(1 == 1)')).toBe('0.0000');
    expect(run('3 != 4')).toBe('1.0000');
    expect(run('T("6") >= 160')).toBe('1.0000');
  });

  it('IF is lazy (no division by zero in the unused branch)', () => {
    expect(run('IF(V("2") == 0, 0, 1 / V("2"))')).toBe('0.0025');
    expect(run('IF(V("9") == 0, 0, 1 / V("9"))')).toBe('0.0000');
  });

  it('reports division by zero', () => {
    expect(codeOf(() => run('1 / 0'))).toBe('DIVISION_BY_ZERO');
  });

  it('collects the references by column', () => {
    const refs = collectRefs(
      parseExpression('POS(SUMT("6","11") - T("2")) + V("7")'),
    );

    expect(refs.tax.sort()).toEqual(['11', '2', '6']);
    expect(refs.value).toEqual(['7']);
  });

  it('refuses anything that is not a formula (no eval, no globals)', () => {
    expect(codeOf(() => parseExpression('process.exit(1)'))).toBe(
      'UNEXPECTED_CHARACTER',
    );
    expect(codeOf(() => parseExpression('require("fs")'))).toBe(
      'UNKNOWN_FUNCTION',
    );
    expect(codeOf(() => parseExpression('constructor'))).toBe('UNKNOWN_NAME');
    expect(codeOf(() => parseExpression('1 +'))).toBe('UNEXPECTED_TOKEN');
    expect(codeOf(() => parseExpression('(1 + 2'))).toBe('MISSING_PAREN');
    expect(codeOf(() => parseExpression('V(1)'))).toBe('BAD_REFERENCE');
    expect(codeOf(() => parseExpression('V("a","b")'))).toBe('BAD_ARITY');
    expect(codeOf(() => parseExpression('1.2.3'))).toBe('BAD_NUMBER');
    expect(codeOf(() => parseExpression('"abc'))).toBe('UNTERMINATED_STRING');
    expect(codeOf(() => parseExpression(''))).toBe('EMPTY_EXPRESSION');
    expect(codeOf(() => parseExpression('1 + ' + 'x'.repeat(2100)))).toBe(
      'EXPRESSION_TOO_LONG',
    );
    expect(
      codeOf(() => parseExpression('('.repeat(60) + '1' + ')'.repeat(60))),
    ).toBe('TOO_DEEP');
  });

  it('a text value is not a number', () => {
    expect(codeOf(() => run('"a" + 1'))).toBe('TEXT_IN_ARITHMETIC');
  });
});
