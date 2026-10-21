import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';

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

  findAccount(id: string): Promise<ReportAccountRow | undefined> {
    return this.databaseService
      .getConnection()<ReportAccountRow>('acc_accounts')
      .withSchema(APP)
      .select(
        'id',
        'code',
        'name',
        'account_type',
        'normal_balance',
        'parent_account_id',
        'level',
        'is_postable',
        'is_active',
      )
      .where({ id })
      .first();
  }

  findAllAccounts(): Promise<ReportAccountRow[]> {
    return this.databaseService
      .getConnection()<ReportAccountRow>('acc_accounts')
      .withSchema(APP)
      .select(
        'id',
        'code',
        'name',
        'account_type',
        'normal_balance',
        'parent_account_id',
        'level',
        'is_postable',
        'is_active',
      )
      .orderBy('code', 'asc');
  }

  /*
   * Sum of debit / credit for the account sub-tree in a date range.
   * `before` → strictly before that date (opening balance).
   */
  async sumLedger(
    filters: LedgerFilters,
    range: { from?: string; to?: string; before?: string },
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

    const result = await this.databaseService.getConnection().raw<{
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

    const result = await this.databaseService.getConnection().raw<{
      rows: LedgerLineRow[];
    }>(
      `${ACCOUNT_TREE}
       SELECT *
         FROM (
           SELECT e.id                AS entry_id,
                  e.entry_number,
                  e.entry_date::text  AS entry_date,
                  e.entry_type,
                  e.status            AS entry_status,
                  e.description       AS entry_description,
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
                    ORDER BY e.entry_date, e.entry_number, l.line_no
                    ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
                  )::text             AS cumulative_net
             FROM ${APP}.acc_journal_lines l
             JOIN ${APP}.acc_journal_entries e ON e.id = l.entry_id
             JOIN ${APP}.acc_accounts a ON a.id = l.account_id
             LEFT JOIN ${APP}.branches b ON b.id = l.branch_id
            WHERE ${conditions.join(' AND ')}
         ) ledger
        ORDER BY entry_date, entry_number, line_no
        LIMIT ? OFFSET ?`,
      params,
    );

    return result.rows;
  }

  /*
   * FR-ACC-012 — per-account totals: before `from` (opening) and
   * between `from` and `to` (period).
   */
  async aggregateTrialBalance(input: {
    from: string;
    to: string;
    branchId?: string;
  }): Promise<TrialBalanceAggregateRow[]> {
    const params: Knex.Value[] = [
      input.from,
      input.from,
      input.from,
      input.from,
      input.to,
    ];

    let branchCondition = '';

    if (input.branchId) {
      branchCondition = 'AND l.branch_id = ?';
      params.push(input.branchId);
    }

    const result = await this.databaseService.getConnection().raw<{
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
          ${branchCondition}
        GROUP BY l.account_id`,
      params,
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

    return conditions;
  }
}
