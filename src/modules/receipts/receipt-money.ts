import Decimal from 'decimal.js';

import type { ReceiptLang, ReceiptLineSpecial } from './receipt.types';

const ZERO = new Decimal(0);

/* currencies with 3 decimals (ISO 4217); every other currency prints 2 */
const THREE_DECIMALS = new Set([
  'JOD',
  'KWD',
  'BHD',
  'OMR',
  'TND',
  'LYD',
  'IQD',
]);
const ZERO_DECIMALS = new Set(['JPY', 'KRW', 'VND']);

export function currencyDecimals(code: string | null | undefined): number {
  const c = (code ?? 'JOD').toUpperCase();

  if (THREE_DECIMALS.has(c)) return 3;
  if (ZERO_DECIMALS.has(c)) return 0;

  return 2;
}

const AR_LABELS: Record<string, string> = {
  JOD: 'د.أ',
  KWD: 'د.ك',
  BHD: 'د.ب',
  OMR: 'ر.ع',
  SAR: 'ر.س',
  AED: 'د.إ',
  QAR: 'ر.ق',
  EGP: 'ج.م',
  USD: '$',
  EUR: '€',
};

export function currencyLabel(
  code: string | null | undefined,
  lang: ReceiptLang,
): string {
  const c = (code ?? 'JOD').toUpperCase();

  return lang === 'ar' ? (AR_LABELS[c] ?? c) : c;
}

export function dec(value: Decimal.Value | null | undefined): Decimal {
  if (value === null || value === undefined || value === '') return ZERO;

  try {
    return new Decimal(value);
  } catch {
    return ZERO;
  }
}

/* the stored 4-decimal figure, printed with the decimals of the currency (half-up) */
export function fmt(
  value: Decimal.Value | null | undefined,
  decimals: number,
): string {
  return dec(value)
    .toDecimalPlaces(decimals, Decimal.ROUND_HALF_UP)
    .toFixed(decimals);
}

/* quantities: no trailing zeros ("2", "0.375") */
export function fmtQty(value: Decimal.Value | null | undefined): string {
  const d = dec(value).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);

  return d.isInteger()
    ? d.toFixed(0)
    : d.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
}

/* 16.0000 -> "16", 5.5 -> "5.5" */
export function rateLabel(rate: Decimal.Value | null | undefined): string {
  const d = dec(rate).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);

  return d.isInteger()
    ? d.toFixed(0)
    : d.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
}

/*
 * "special tax: 2 x 11.000 = 22.000": the per-unit figure is only printed
 * when quantity x per unit gives exactly the stored amount at the printed
 * decimals (a fixed amount per unit). A percentage special tax prints the
 * amount only.
 */
export function specialLine(
  quantity: Decimal.Value,
  amount: Decimal.Value | null | undefined,
  decimals: number,
): ReceiptLineSpecial | null {
  const total = dec(amount);

  if (total.lte(0)) return null;

  const qty = dec(quantity);
  const perUnit = qty.gt(0)
    ? total.dividedBy(qty).toDecimalPlaces(decimals, Decimal.ROUND_HALF_UP)
    : null;
  const exact =
    perUnit !== null &&
    perUnit
      .times(qty)
      .toDecimalPlaces(decimals, Decimal.ROUND_HALF_UP)
      .eq(total.toDecimalPlaces(decimals, Decimal.ROUND_HALF_UP));

  return {
    quantity: fmtQty(qty),
    per_unit: exact && perUnit !== null ? perUnit.toFixed(decimals) : null,
    amount: total.toFixed(decimals),
  };
}
