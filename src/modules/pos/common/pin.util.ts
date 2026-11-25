/*
 * FR-POS-021 — PIN rules: 4 to 8 digits, nothing guessable.
 */
export type PinProblem = 'format' | 'repeated' | 'sequence';

export function checkPinStrength(pin: string): PinProblem | null {
  if (!/^\d{4,8}$/.test(pin)) {
    return 'format';
  }

  if (/^(\d)\1+$/.test(pin)) {
    return 'repeated';
  }

  const digits = [...pin].map(Number);
  const ascending = digits.every((d, i) => i === 0 || d === digits[i - 1] + 1);
  const descending = digits.every((d, i) => i === 0 || d === digits[i - 1] - 1);

  if (ascending || descending) {
    return 'sequence';
  }

  return null;
}
