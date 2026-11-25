/*
 * Decimal places of the money of a currency (ISO 4217 minor units). Document
 * amounts are rounded to these places, not to the 4 places the database keeps:
 * a credit note for half of a 7.000 JOD invoice is 3.500, never 3.5001.
 * Unknown codes use 2 (the ISO majority); an empty code uses 3 (this restaurant's JOD).
 */
const THREE = new Set(['JOD', 'KWD', 'BHD', 'OMR', 'TND', 'LYD', 'IQD']);
const ZERO = new Set(['JPY', 'KRW', 'VND', 'CLP', 'ISK', 'UGX', 'XAF', 'XOF']);

export function currencyDecimals(code: string | null | undefined): number {
  const upper = (code ?? '').toUpperCase();

  if (upper === '' || THREE.has(upper)) return 3;
  if (ZERO.has(upper)) return 0;

  return 2;
}
