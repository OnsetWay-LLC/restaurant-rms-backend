import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';

import type { LedgerSourceRow } from './ledger-sources';

import type {
  LedgerFilters,
  LedgerLineRow,
  ReportAccountRow,
  SumRow,
  TrialBalanceAggregateRow,
} from './reports.types';

const APP = 'app';

/*
 * Ledger = lines of posted entries. A reversed entry stays in the
 * ledger; its reversal entry cancels it out.
 */
const POSTED = `e.status IN ('posted', 'reversed')`;

/*
 * A fixed, unique order for ledger lines: entry date, then the entry
 * number as a NUMBER (JE-000009 < JE-000010 < JE-1000000: shorter first,
 * then text), then the line number inside the entry.
 */
const LEDGER_WINDOW_ORDER =
  'e.entry_date, LENGTH(e.entry_number), e.entry_number, l.line_no';
const LEDGER_ORDER = 'entry_date, LENGTH(entry_number), entry_number, line_no';

/*
 * before_closing: the fiscal-year closing entry and its reversal cancel
 * out, so leaving out both shows the books as if the year was never
 * closed. The data itself is untouched.
 */
const EXCLUDE_CLOSING = `AND e.entry_type <> 'closing'
  AND NOT (
    e.entry_type = 'reversal'
    AND e.reverses_entry_id IN (
      SELECT id FROM ${APP}.acc_journal_entries
       WHERE entry_type = 'closing'
    )
  )`;

/* the plain connection, or the snapshot transaction of one report */
type Db = Knex | Knex.Transaction;

/*
 * The account and all its descendants (a header shows its sub-tree).
 */
const ACCOUNT_TREE = `
  WITH RECURSIVE account_tree AS (
    SELECT id FROM ${APP}.acc_accounts WHERE id = ?
    UNION ALL
    SELECT a.id
      FROM ${APP}.acc_accounts a
      JOIN account_tree t ON a.parent_account_id = t.id
  )
`;

@Injectable()
export class ReportsRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  /*
   * One report = one consistent picture of the books: every query of the
   * report runs in the same read-only REPEATABLE READ transaction, so an
   * entry posted while the report loads cannot show in the totals but
   * not in the lines (or the opposite).
   */
  readSnapshot<T>(handler: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
    return this.databaseService.getConnection().transaction(handler, {
      isolationLevel: 'repeatable read',
      readOnly: true,
    });
  }

  private connection(db?: Db): Db {
    return db ?? this.databaseService.getConnection();
  }

  findAccount(id: string, db?: Db): Promise<ReportAccountRow | undefined> {
    return this.connection(db)<ReportAccountRow>('acc_accounts')
      .withSchema(APP)
      .select(
        'id',
        'code',
        'name',
        'names',
        'account_type',
        'normal_balance',
        'parent_account_id',
        'level',
        'is_postable',
        'is_active',
        'book_branch_id',
      )
      .where({ id })
      .first();
  }

  /* the restaurant currency code (null when the profile is not set) */
  async baseCurrencyCode(db?: Db): Promise<string | null> {
    const row = await this.connection(db)('restaurant_profile')
      .withSchema(APP)
      .select('currency_code')
      .first<{ currency_code: string } | undefined>();

    return row?.currency_code ?? null;
  }

  findAllAccounts(
    bookBranchIds: string[],
    db?: Db,
  ): Promise<ReportAccountRow[]> {
    return this.connection(db)<ReportAccountRow>('acc_accounts')
      .withSchema(APP)
      .select(
        'id',
        'code',
        'name',
        'names',
        'account_type',
        'normal_balance',
        'parent_account_id',
        'level',
        'is_postable',
        'is_active',
        'book_branch_id',
        'statement',
        'type_code',
        'system_key',
        'counterpart_branch_id',
        'mother_account_code',
        'cash_flow_class',
      )
      .whereIn('book_branch_id', bookBranchIds)
      .orderBy('code', 'asc');
  }

  /*
   * O1 - contract type of the given branches (consolidation scope).
   */
  async contractTypesByBranch(
    branchIds: string[],
  ): Promise<{ id: string; contract_type: string }[]> {
    if (branchIds.length === 0) return [];

    return this.databaseService
      .getConnection()('branches')
      .withSchema(APP)
      .select<{ id: string; contract_type: string }[]>('id', 'contract_type')
      .whereIn('id', branchIds);
  }

  /*
   * ACC-ENT — net (debit − credit) per account of several books in a
   * date range (consolidated view).
   */
  async netByAccount(
    bookBranchIds: string[],
    from: string,
    to: string,
  ): Promise<{ account_id: string; net: string }[]> {
    const result = await this.databaseService.getConnection().raw<{
      rows: { account_id: string; net: string }[];
    }>(
      `SELECT l.account_id,
              COALESCE(SUM(l.debit - l.credit), 0)::text AS net
         FROM ${APP}.acc_journal_lines l
         JOIN ${APP}.acc_journal_entries e ON e.id = l.entry_id
        WHERE ${POSTED}
          AND e.book_branch_id = ANY (?::uuid[])
          AND e.entry_date >= ?
          AND e.entry_date <= ?
        GROUP BY l.account_id`,
      [bookBranchIds, from, to],
    );

    return result.rows;
  }

  /*
   * Sum of debit / credit for the account sub-tree in a date range.
   * `before` → strictly before that date (opening balance).
   */
  async sumLedger(
    filters: LedgerFilters,
    range: { from?: string; to?: string; before?: string },
    db?: Db,
  ): Promise<SumRow> {
    const params: Knex.Value[] = [filters.accountId];
    const conditions = this.lineConditions(filters, params);

    if (range.before) {
      conditions.push('e.entry_date < ?');
      params.push(range.before);
    }

    if (range.from) {
      conditions.push('e.entry_date >= ?');
      params.push(range.from);
    }

    if (range.to) {
      conditions.push('e.entry_date <= ?');
      params.push(range.to);
    }

    const result = await this.connection(db).raw<{
      rows: SumRow[];
    }>(
      `${ACCOUNT_TREE}
       SELECT COALESCE(SUM(l.debit), 0)::text  AS debit,
              COALESCE(SUM(l.credit), 0)::text AS credit,
              COUNT(*)::text                    AS line_count
         FROM ${APP}.acc_journal_lines l
         JOIN ${APP}.acc_journal_entries e ON e.id = l.entry_id
        WHERE ${conditions.join(' AND ')}`,
      params,
    );

    return result.rows[0] ?? { debit: '0', credit: '0', line_count: '0' };
  }

  /*
   * FR-ACC-011 — ledger lines in chronological order with the
   * cumulative net (debit − credit) from the start of the range, so
   * the running balance stays correct across pages.
   */
  async findLedgerLines(
    filters: LedgerFilters,
    limit: number,
    offset: number,
    db?: Db,
  ): Promise<LedgerLineRow[]> {
    const params: Knex.Value[] = [filters.accountId];
    const conditions = this.lineConditions(filters, params);

    if (filters.from) {
      conditions.push('e.entry_date >= ?');
      params.push(filters.from);
    }

    if (filters.to) {
      conditions.push('e.entry_date <= ?');
      params.push(filters.to);
    }

    params.push(limit, offset);

    const result = await this.connection(db).raw<{
      rows: LedgerLineRow[];
    }>(
      `${ACCOUNT_TREE}
       SELECT page.*,
              cp.counter_count,
              cp.counter_account_id,
              cp.counter_code,
              cp.counter_name
         FROM (
           SELECT *
             FROM (
               SELECT e.id                AS entry_id,
                      e.entry_number,
                      e.entry_date::text  AS entry_date,
                      e.entry_type,
                      e.status            AS entry_status,
                      e.description       AS entry_description,
                      to_char(e.posted_at AT TIME ZONE 'UTC',
                              'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS posted_at,
                      e.source_module,
                      e.source_event_id,
                      e.posting_group_id::text AS posting_group_id,
                      l.id                AS line_id,
                      l.line_no,
                      l.description       AS line_description,
                      l.account_id,
                      a.code              AS account_code,
                      a.name              AS account_name,
                      l.branch_id,
                      b.name              AS branch_name,
                      l.debit::text       AS debit,
                      l.credit::text      AS credit,
                      l.currency_code,
                      l.original_debit::text  AS original_debit,
                      l.original_credit::text AS original_credit,
                      l.fx_rate::text     AS fx_rate,
                      e.fx_is_stale,
                      SUM(l.debit - l.credit) OVER (
                        ORDER BY ${LEDGER_WINDOW_ORDER}
                        ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
                      )::text             AS cumulative_net
                 FROM ${APP}.acc_journal_lines l
                 JOIN ${APP}.acc_journal_entries e ON e.id = l.entry_id
                 JOIN ${APP}.acc_accounts a ON a.id = l.account_id
                 LEFT JOIN ${APP}.branches b ON b.id = l.branch_id
                WHERE ${conditions.join(' AND ')}
             ) ledger
            ORDER BY ${LEDGER_ORDER}
            LIMIT ? OFFSET ?
         ) page
         LEFT JOIN LATERAL (
           SELECT COUNT(DISTINCT l2.account_id)::text AS counter_count,
                  CASE WHEN COUNT(DISTINCT l2.account_id) = 1
                       THEN (ARRAY_AGG(l2.account_id::text))[1] END AS counter_account_id,
                  CASE WHEN COUNT(DISTINCT l2.account_id) = 1
                       THEN MIN(a2.code) END AS counter_code,
                  CASE WHEN COUNT(DISTINCT l2.account_id) = 1
                       THEN MIN(a2.name) END AS counter_name
             FROM ${APP}.acc_journal_lines l2
             JOIN ${APP}.acc_accounts a2 ON a2.id = l2.account_id
            WHERE l2.entry_id = page.entry_id
              AND l2.account_id <> page.account_id
         ) cp ON true
        ORDER BY page.entry_date, LENGTH(page.entry_number),
                 page.entry_number, page.line_no`,
      params,
    );

    return result.rows;
  }

  /*
   * FR-ACC-012 — per-account totals: before `from` (opening) and
   * between `from` and `to` (period).
   */
  async aggregateTrialBalance(
    input: {
      from: string;
      to: string;
      bookBranchId: string;
      branchId?: string;
      /* period statements leave the fiscal-year closing entry out */
      excludeClosing?: boolean;
    },
    db?: Db,
  ): Promise<TrialBalanceAggregateRow[]> {
    const params: Knex.Value[] = [
      input.from,
      input.from,
      input.from,
      input.from,
      input.to,
      input.bookBranchId,
    ];

    let branchCondition = '';

    if (input.branchId) {
      branchCondition = 'AND l.branch_id = ?';
      params.push(input.branchId);
    }

    const closingCondition = input.excludeClosing ? EXCLUDE_CLOSING : '';

    const result = await this.connection(db).raw<{
      rows: TrialBalanceAggregateRow[];
    }>(
      `SELECT l.account_id,
              COALESCE(SUM(l.debit)  FILTER (WHERE e.entry_date <  ?), 0)::text AS opening_debit,
              COALESCE(SUM(l.credit) FILTER (WHERE e.entry_date <  ?), 0)::text AS opening_credit,
              COALESCE(SUM(l.debit)  FILTER (WHERE e.entry_date >= ?), 0)::text AS period_debit,
              COALESCE(SUM(l.credit) FILTER (WHERE e.entry_date >= ?), 0)::text AS period_credit
         FROM ${APP}.acc_journal_lines l
         JOIN ${APP}.acc_journal_entries e ON e.id = l.entry_id
        WHERE ${POSTED}
          AND e.entry_date <= ?
          AND e.book_branch_id = ?
          ${branchCondition}
          ${closingCondition}
        GROUP BY l.account_id`,
      params,
    );

    return result.rows;
  }

  /*
   * VAT paid to / refunded by the tax authority: lines on the given VAT
   * accounts that come from cash vouchers. They settle the liability,
   * they are not output or input movements of the return.
   */
  async aggregateVatSettlements(
    input: {
      from: string;
      to: string;
      bookBranchId: string;
      accountIds: string[];
      branchId?: string;
    },
    db?: Db,
  ): Promise<{ account_id: string; debit: string; credit: string }[]> {
    if (input.accountIds.length === 0) return [];

    const params: Knex.Value[] = [
      input.from,
      input.to,
      input.bookBranchId,
      ...input.accountIds,
    ];
    const marks = input.accountIds.map(() => '?').join(', ');

    let branchCondition = '';

    if (input.branchId) {
      branchCondition = 'AND l.branch_id = ?';
      params.push(input.branchId);
    }

    const result = await this.connection(db).raw<{
      rows: { account_id: string; debit: string; credit: string }[];
    }>(
      `SELECT l.account_id,
              COALESCE(SUM(l.debit), 0)::text  AS debit,
              COALESCE(SUM(l.credit), 0)::text AS credit
         FROM ${APP}.acc_journal_lines l
         JOIN ${APP}.acc_journal_entries e ON e.id = l.entry_id
        WHERE ${POSTED}
          AND e.source_module = 'cash_voucher'
          AND e.entry_date >= ?
          AND e.entry_date <= ?
          AND e.book_branch_id = ?
          AND l.account_id IN (${marks})
          ${branchCondition}
        GROUP BY l.account_id`,
      params,
    );

    return result.rows;
  }

  /*
   * The documents behind a page of ledger lines. Runs outside the
   * snapshot: a failed lookup must never abort the report.
   */
  async findSources(eventIds: string[], db?: Db): Promise<LedgerSourceRow[]> {
    if (eventIds.length === 0) return [];

    const ids = `{${eventIds.join(',')}}`;
    const result = await this.connection(db).raw<{ rows: LedgerSourceRow[] }>(
      `SELECT DISTINCT type, ref_id, number, doc_id
         FROM (
           SELECT 'purchase_invoice' AS type, i.id::text AS ref_id,
                  i.invoice_number AS number, i.id::text AS doc_id
             FROM ${APP}.pur_invoices i WHERE i.id = ANY (?::uuid[])
           UNION ALL
           SELECT 'supplier_return', r.id::text, r.return_number, r.id::text
             FROM ${APP}.pur_returns r WHERE r.id = ANY (?::uuid[])
           UNION ALL
           SELECT 'cash_voucher', v.id::text, v.voucher_number, v.id::text
             FROM ${APP}.acc_cash_vouchers v WHERE v.id = ANY (?::uuid[])
           UNION ALL
           SELECT 'payroll_run', p.id::text,
                  to_char(p.period_month, 'YYYY-MM'), p.id::text
             FROM ${APP}.hr_payroll_runs p WHERE p.id = ANY (?::uuid[])
           UNION ALL
           SELECT 'advance_request', a.id::text, a.request_number, a.id::text
             FROM ${APP}.adv_advance_requests a WHERE a.id = ANY (?::uuid[])
           UNION ALL
           SELECT 'advance_repayment', t.id::text, a.request_number, a.id::text
             FROM ${APP}.adv_repayment_transactions t
             JOIN ${APP}.adv_advance_requests a ON a.id = t.advance_id
            WHERE t.id = ANY (?::uuid[])
           UNION ALL
           SELECT 'inventory_voucher', vl.movement_group_id::text,
                  v.voucher_number, v.id::text
             FROM ${APP}.inv_voucher_lines vl
             JOIN ${APP}.inv_vouchers v ON v.id = vl.voucher_id
            WHERE vl.movement_group_id = ANY (?::uuid[])
           UNION ALL
           SELECT 'transfer_voucher', tl.movement_group_id::text,
                  tv.voucher_number, tv.transfer_id::text
             FROM ${APP}.trf_voucher_lines tl
             JOIN ${APP}.trf_vouchers tv ON tv.id = tl.voucher_id
            WHERE tl.movement_group_id = ANY (?::uuid[])
           UNION ALL
           SELECT 'goods_receipt', gl.movement_group_id::text,
                  g.grn_number, g.id::text
             FROM ${APP}.pur_goods_receipt_lines gl
             JOIN ${APP}.pur_goods_receipts g ON g.id = gl.receipt_id
            WHERE gl.movement_group_id = ANY (?::uuid[])
           UNION ALL
           SELECT 'supplier_return', rl.movement_group_id::text,
                  r.return_number, r.id::text
             FROM ${APP}.pur_return_lines rl
             JOIN ${APP}.pur_returns r ON r.id = rl.return_id
            WHERE rl.movement_group_id = ANY (?::uuid[])
         ) sources`,
      Array.from({ length: 10 }, () => ids),
    );

    return result.rows;
  }

  private lineConditions(
    filters: LedgerFilters,
    params: Knex.Value[],
  ): string[] {
    const conditions = [
      POSTED,
      'l.account_id IN (SELECT id FROM account_tree)',
    ];

    if (filters.branchId) {
      conditions.push('l.branch_id = ?');
      params.push(filters.branchId);
    }

    if (filters.excludeClosing) {
      conditions.push(EXCLUDE_CLOSING.replace(/^AND /, ''));
    }

    return conditions;
  }
}
