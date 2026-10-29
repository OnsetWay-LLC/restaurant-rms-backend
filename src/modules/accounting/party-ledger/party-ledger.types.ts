/*
 * Checklist item #7 — party statements and aging (collections / dues).
 * Customers join when CRM has per-customer accounts.
 */
export const PARTY_LEDGER_TYPES = {
  supplier: 'supplier',
  delivery_provider: 'delivery_provider',
} as const;

export type PartyLedgerType = keyof typeof PARTY_LEDGER_TYPES;

export interface PartyAccountRef {
  party_id: string;
  code: string;
  name: string;
  account_id: string;
  account_code: string;
  account_name: string;
}

export interface PartyLedgerLine {
  entry_id: string;
  entry_number: string;
  entry_date: string;
  entry_type: string;
  source_module: string | null;
  description: string | null;
  debit: string;
  credit: string;
  /* running balance in the party's natural direction */
  balance: string;
}

export interface AgingBuckets {
  /* by days since the date of the open item */
  d0_30: string;
  d31_60: string;
  d61_90: string;
  d91_plus: string;
}

export interface PartyStatement {
  party_type: PartyLedgerType;
  party_id: string;
  party_code: string;
  party_name: string;
  book_branch_id: string;
  account: { id: string; code: string; name: string };
  /*
   * supplier → credit (what we owe); delivery_provider → debit (what
   * they owe us). Balances are positive in that direction.
   */
  natural_side: 'debit' | 'credit';
  from: string | null;
  to: string;
  opening_balance: string;
  total_debit: string;
  total_credit: string;
  closing_balance: string;
  lines: PartyLedgerLine[];
}

export interface PartyBalanceRow {
  party_id: string;
  code: string;
  name: string;
  account_id: string;
  balance: string;
  /* the open items by age (oldest settled first) */
  aging: AgingBuckets;
  /* money received / paid beyond the open items */
  unapplied: string;
}

export interface PartyBalancesView {
  party_type: PartyLedgerType;
  book_branch_id: string;
  as_of: string;
  natural_side: 'debit' | 'credit';
  items: PartyBalanceRow[];
  totals: { balance: string; aging: AgingBuckets; unapplied: string };
}
