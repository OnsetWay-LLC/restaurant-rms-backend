import Decimal from 'decimal.js';

/*
 * FR-BNK-006 - the scoring rules of the auto-matching engine (pure).
 *
 * Stage 1  exact : the statement reference (or cheque / receipt number)
 *                  appears in the book movement's reference text and the
 *                  amount is equal -> score 100.
 * Stage 2  fuzzy : the amount is equal and the date is inside the
 *                  tolerance window. Score = 60 (amount)
 *                  + up to 30 for date closeness + up to 10 for text
 *                  similarity (capped at 99). Matched when the score is
 *                  >= the threshold (default 85), otherwise suggested.
 * Anything else stays unmatched.
 */
export const DEFAULT_THRESHOLD = 85;
export const DEFAULT_WINDOW_DAYS = 3;

export interface EngineStatementLine {
  id: string;
  txn_date: string;
  amount: string;
  reference: string | null;
  description: string | null;
  window_days: number;
}

export interface EngineBookLine {
  id: string;
  entry_date: string;
  /* debit - credit of the bank GL account: money in is positive */
  amount: string;
  ref_text: string;
}

export interface EngineDecision {
  statement_line_id: string;
  journal_line_id: string;
  method: 'auto_exact' | 'auto_fuzzy';
  score: number;
  status: 'confirmed' | 'suggested';
}

export interface EngineResult {
  decisions: EngineDecision[];
  ambiguous: string[];
  unmatched: string[];
}

const DAY_MS = 86_400_000;

export function daysBetween(a: string, b: string): number {
  return Math.round(
    Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) /
      DAY_MS,
  );
}

function tokens(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9؀-ۿ]+/)
      .filter((token) => token.length >= 3),
  );
}

export function textSimilarity(a: string, b: string): number {
  const left = tokens(a);
  const right = tokens(b);

  if (left.size === 0 || right.size === 0) return 0;

  let common = 0;

  for (const token of left) {
    if (right.has(token)) common += 1;
  }

  return common / (left.size + right.size - common);
}

/* reference present in the book text: whole token, at least 3 characters */
export function referenceMatches(
  reference: string | null,
  refText: string,
): boolean {
  const ref = (reference ?? '').trim().toLowerCase();

  if (ref.length < 3) return false;

  return (
    tokens(refText).has(ref) ||
    new RegExp(`(^|[^a-z0-9])${escapeRegExp(ref)}($|[^a-z0-9])`).test(
      refText.toLowerCase(),
    )
  );
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function fuzzyScore(
  line: EngineStatementLine,
  book: EngineBookLine,
): number | null {
  if (!new Decimal(line.amount).eq(book.amount)) return null;

  const gap = daysBetween(line.txn_date, book.entry_date);

  if (gap > line.window_days) return null;

  const dateScore = 30 * (1 - gap / (line.window_days + 1));
  const text = textSimilarity(
    `${line.reference ?? ''} ${line.description ?? ''}`,
    book.ref_text,
  );

  return Math.min(99, Math.round(60 + dateScore + 10 * text));
}

/*
 * Runs both stages over the given lines. A book movement is used once; a
 * statement line with several equally good candidates is left for a
 * manual choice (reported in `ambiguous`).
 */
export function runMatching(
  statementLines: EngineStatementLine[],
  bookLines: EngineBookLine[],
  threshold: number = DEFAULT_THRESHOLD,
): EngineResult {
  const used = new Set<string>();
  const decisions: EngineDecision[] = [];
  const ambiguous: string[] = [];
  const done = new Set<string>();

  /* stage 1: exact reference + amount */
  for (const line of statementLines) {
    const candidates = bookLines.filter(
      (book) =>
        !used.has(book.id) &&
        new Decimal(book.amount).eq(line.amount) &&
        referenceMatches(line.reference, book.ref_text),
    );

    if (candidates.length === 1) {
      used.add(candidates[0].id);
      done.add(line.id);
      decisions.push({
        statement_line_id: line.id,
        journal_line_id: candidates[0].id,
        method: 'auto_exact',
        score: 100,
        status: 'confirmed',
      });
    } else if (candidates.length > 1) {
      done.add(line.id);
      ambiguous.push(line.id);
    }
  }

  /* stage 2: amount + date window */
  for (const line of statementLines) {
    if (done.has(line.id)) continue;

    const scored: { book: EngineBookLine; score: number }[] = [];

    for (const book of bookLines) {
      if (used.has(book.id)) continue;

      const score = fuzzyScore(line, book);

      if (score !== null) scored.push({ book, score });
    }

    if (scored.length === 0) continue;

    scored.sort((a, b) => b.score - a.score);

    if (scored.length > 1 && scored[0].score === scored[1].score) {
      ambiguous.push(line.id);
      continue;
    }

    used.add(scored[0].book.id);
    decisions.push({
      statement_line_id: line.id,
      journal_line_id: scored[0].book.id,
      method: 'auto_fuzzy',
      score: scored[0].score,
      status: scored[0].score >= threshold ? 'confirmed' : 'suggested',
    });
  }

  const touched = new Set([
    ...decisions.map((decision) => decision.statement_line_id),
    ...ambiguous,
  ]);

  return {
    decisions,
    ambiguous,
    unmatched: statementLines
      .filter((line) => !touched.has(line.id))
      .map((line) => line.id),
  };
}
