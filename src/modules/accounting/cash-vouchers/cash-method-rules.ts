import type { CashVoucherKind, CashVoucherMethod } from './cash-vouchers.types';

/*
 * A payment method has to match the kind of account the money moves
 * through: cash only through a cash box (1101), a transfer / cheque / card /
 * wallet only through a bank (1102). A receipt by card / wallet / cheque may
 * also land in a collection (clearing) account (1103).
 *
 * The class comes from the account code (the chart's parent of a code is
 * its prefix). An account outside 1101 / 1102 / 1103 — for example one a
 * manual-mode book added — has no class and is not checked.
 */
export type CashAccountClass = 'cash' | 'bank' | 'clearing' | 'other';

export function classifyCashAccount(code: string): CashAccountClass {
  if (code.startsWith('1101')) return 'cash';
  if (code.startsWith('1102')) return 'bank';
  if (code.startsWith('1103')) return 'clearing';

  return 'other';
}

/* null: allowed; otherwise a short reason */
export function methodAccountMismatch(
  method: CashVoucherMethod | undefined | null,
  accountCode: string,
  kind: CashVoucherKind,
): string | null {
  if (!method) return null;

  const accountClass = classifyCashAccount(accountCode);

  if (accountClass === 'other') return null;

  let allowed: CashAccountClass[];

  if (method === 'cash') {
    allowed = ['cash'];
  } else if (kind === 'receipt') {
    allowed = ['bank', 'clearing'];
  } else {
    allowed = ['bank'];
  }

  if (allowed.includes(accountClass)) return null;

  return method === 'cash'
    ? 'A cash payment must go through a cash account (1101).'
    : 'A transfer / cheque / card / wallet must go through a bank account (1102)' +
        (kind === 'receipt' ? ' or a collection account (1103).' : '.');
}
