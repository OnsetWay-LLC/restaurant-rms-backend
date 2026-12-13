import Decimal from 'decimal.js';

export type StatementKind = 'invoice' | 'payment' | 'credit';
export type MatchStatus = 'matched' | 'pending_review' | 'unmatched';

export interface StatementLineInput {
  line_date: string | null;
  reference: string | null;
  kind: StatementKind;
  amount: string;
}

/* one system document the supplier's line can be matched to */
export interface MatchCandidate {
  id: string;
  kind: StatementKind;
  /* every reference the supplier might quote (their invoice no., our number …) */
  refs: string[];
  amount: string;
  date: string | null;
  /* what to store on the line when matched */
  target: {
    invoice_id?: string;
    payment_id?: string;
    return_id?: string;
    debit_note_id?: string;
  };
}

export const STATEMENT_DIFF_CODES = [
  'AMOUNT_DIFFERS',
  'REFERENCE_NOT_FOUND_SAME_AMOUNT',
  'NO_REFERENCE_SAME_AMOUNT',
  'AMBIGUOUS_AMOUNT',
  'NOT_RECORDED',
  'NOT_ON_STATEMENT',
] as const;

export type StatementDiffCode = (typeof STATEMENT_DIFF_CODES)[number];

export interface MatchResult {
  match_status: MatchStatus;
  diff_reason: string | null;
  /* stable machine code next to the English diff_reason */
  diff_code: StatementDiffCode | null;
  candidate: MatchCandidate | null;
}

const DAY_MS = 86_400_000;
const DATE_WINDOW_DAYS = 3;
const EPS = new Decimal('0.005');

const norm = (value: string | null | undefined): string =>
  (value ?? '').trim().toLowerCase();

function dayDiff(a: string | null, b: string | null): number | null {
  if (!a || !b) {
    return null;
  }

  return Math.abs(Date.parse(a) - Date.parse(b)) / DAY_MS;
}

/*
 * BR-PUR-14 — automatic matching of one external statement line:
 *  1. same reference + same amount → matched;
 *  2. same reference, other amount → pending_review (amount differs);
 *  3. no reference hit: a single unused document with the same amount
 *     and a date within 3 days → pending_review (confirm by hand);
 *  4. otherwise → pending_review "not found in the system".
 * `used` holds candidate ids already taken by earlier lines.
 */
export function matchStatementLine(
  line: StatementLineInput,
  candidates: MatchCandidate[],
  used: Set<string>,
): MatchResult {
  const pool = candidates.filter(
    (c) => c.kind === line.kind && !used.has(c.id),
  );
  const ref = norm(line.reference);
  const amount = new Decimal(line.amount);

  if (ref) {
    const byRef = pool.find((c) => c.refs.some((r) => norm(r) === ref));

    if (byRef) {
      const diff = amount.minus(byRef.amount);

      if (diff.abs().lte(EPS)) {
        return {
          match_status: 'matched',
          diff_reason: null,
          diff_code: null,
          candidate: byRef,
        };
      }

      return {
        match_status: 'pending_review',
        diff_code: 'AMOUNT_DIFFERS',
        diff_reason: `Amount differs: statement ${amount.toFixed(4)} vs system ${new Decimal(byRef.amount).toFixed(4)}`,
        candidate: byRef,
      };
    }
  }

  const byAmount = pool.filter((c) => {
    if (new Decimal(c.amount).minus(amount).abs().gt(EPS)) {
      return false;
    }

    const d = dayDiff(line.line_date, c.date);

    return d === null || d <= DATE_WINDOW_DAYS;
  });

  if (byAmount.length === 1) {
    return {
      match_status: 'pending_review',
      diff_code: ref
        ? 'REFERENCE_NOT_FOUND_SAME_AMOUNT'
        : 'NO_REFERENCE_SAME_AMOUNT',
      diff_reason: ref
        ? 'Reference not found; one document has the same amount and date — confirm'
        : 'No reference; one document has the same amount and date — confirm',
      candidate: byAmount[0],
    };
  }

  if (byAmount.length > 1) {
    return {
      match_status: 'pending_review',
      diff_code: 'AMBIGUOUS_AMOUNT',
      diff_reason:
        'Several documents have the same amount and date — choose manually',
      candidate: null,
    };
  }

  return {
    match_status: 'pending_review',
    diff_code: 'NOT_RECORDED',
    diff_reason:
      line.kind === 'payment'
        ? 'Payment on the statement is not recorded in the system'
        : line.kind === 'invoice'
          ? 'Invoice on the statement is not recorded in the system'
          : 'Credit on the statement is not recorded in the system',
    candidate: null,
  };
}
