import { matchStatementLine } from './statement-matching';
import type { MatchCandidate } from './statement-matching';

const inv = (
  id: string,
  ref: string,
  amount: string,
  date = '2026-10-10',
): MatchCandidate => ({
  id,
  kind: 'invoice',
  refs: [ref],
  amount,
  date,
  target: { invoice_id: id },
});

describe('matchStatementLine', () => {
  const line = {
    line_date: '2026-10-10',
    reference: 'INV-7',
    kind: 'invoice' as const,
    amount: '100.0000',
  };

  it('matches on reference and amount', () => {
    const r = matchStatementLine(line, [inv('a', 'inv-7', '100')], new Set());

    expect(r.match_status).toBe('matched');
    expect(r.candidate?.id).toBe('a');
  });

  it('flags an amount difference for review', () => {
    const r = matchStatementLine(line, [inv('a', 'INV-7', '90')], new Set());

    expect(r.match_status).toBe('pending_review');
    expect(r.diff_reason).toContain('Amount differs');
  });

  it('falls back to a unique amount/date hit as pending_review', () => {
    const r = matchStatementLine(
      line,
      [inv('a', 'X', '100', '2026-10-12')],
      new Set(),
    );

    expect(r.match_status).toBe('pending_review');
    expect(r.candidate?.id).toBe('a');
  });

  it('flags several same-amount candidates and unknown lines', () => {
    const two = [inv('a', 'X', '100'), inv('b', 'Y', '100')];

    expect(matchStatementLine(line, two, new Set()).candidate).toBeNull();
    expect(
      matchStatementLine({ ...line, kind: 'payment' }, [], new Set())
        .diff_reason,
    ).toContain('not recorded');
  });

  it('does not reuse a document already taken', () => {
    const r = matchStatementLine(
      line,
      [inv('a', 'INV-7', '100')],
      new Set(['a']),
    );

    expect(r.match_status).toBe('pending_review');
  });
});
