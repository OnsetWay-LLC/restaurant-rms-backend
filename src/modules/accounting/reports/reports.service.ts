import {
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { isBranchInScope } from '../../../auth/authorization/data-scope';

import { BookAccessService } from '../books/book-access.service';
import { BooksService } from '../books/books.service';
import { isValidDate } from '../fiscal/fiscal-calendar';
import { FiscalService } from '../fiscal/fiscal.service';

import type { ConsolidatedQueryDto } from './dto/consolidated-query.dto';
import type { GeneralLedgerQueryDto } from './dto/general-ledger-query.dto';
import type { LedgerOverviewQueryDto } from './dto/ledger-overview-query.dto';
import type { TrialBalanceQueryDto } from './dto/trial-balance-query.dto';

import { csvAmount, toCsv } from './ledger-csv';
import { LEDGER_MODULE_TYPES, LEDGER_SOURCE_TYPES } from './ledger-sources';

import { ReportsRepository } from './reports.repository';

import type {
  BalanceSide,
  ConsolidatedNode,
  ConsolidatedView,
  ConsolidationCheck,
  GeneralLedgerView,
  LedgerCounter,
  LedgerLineRow,
  LedgerOverviewRow,
  LedgerOverviewView,
  LedgerSourceRef,
  ReportAccountRow,
  ReportCurrency,
  ReportWarning,
  TrialBalanceAmounts,
  TrialBalanceRow,
  TrialBalanceView,
} from './reports.types';

const DP = 4;
/* the largest export (lines of one account); above it the caller narrows the period */
const EXPORT_MAX_LINES = 100000;
const EXPORT_CHUNK = 2000;

/*
 * Lower bound used when `from` is not sent (all history).
 */
const BEGINNING = '1900-01-01';

interface Net {
  opening: Decimal;
  periodDebit: Decimal;
  periodCredit: Decimal;
}

function zeroNet(): Net {
  return {
    opening: new Decimal(0),
    periodDebit: new Decimal(0),
    periodCredit: new Decimal(0),
  };
}

/*
 * Signed net (debit − credit) → two columns: debit side / credit side.
 */
function split(net: Decimal): { debit: string; credit: string } {
  return {
    debit: (net.gt(0) ? net : new Decimal(0)).toFixed(DP),
    credit: (net.lt(0) ? net.negated() : new Decimal(0)).toFixed(DP),
  };
}

function toAmounts(net: Net): TrialBalanceAmounts {
  const opening = split(net.opening);
  const closing = split(
    net.opening.plus(net.periodDebit).minus(net.periodCredit),
  );

  return {
    opening_debit: opening.debit,
    opening_credit: opening.credit,
    period_debit: net.periodDebit.toFixed(DP),
    period_credit: net.periodCredit.toFixed(DP),
    closing_debit: closing.debit,
    closing_credit: closing.credit,
  };
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/*
 * The side a signed net (debit − credit) really sits on.
 */
function sideOfNet(net: Decimal): BalanceSide {
  if (net.isZero()) return 'zero';

  return net.gt(0) ? 'debit' : 'credit';
}

/*
 * FR-ACC-011 / 012 — read-only reports over posted entries
 * (parent only; optional branch filter).
 */
@Injectable()
export class ReportsService {
  private readonly logger = new Logger(ReportsService.name);

  constructor(
    private readonly reportsRepository: ReportsRepository,
    private readonly fiscalService: FiscalService,
    private readonly booksService: BooksService,
    private readonly access: BookAccessService,
  ) {}

  /*
   * GET /accounting/general-ledger/:accountId
   * A header account shows the lines of its whole sub-tree.
   */
  getGeneralLedger(
    accountId: string,
    query: GeneralLedgerQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<GeneralLedgerView> {
    return this.buildGeneralLedger(accountId, query, user, false);
  }

  /*
   * `all`: every line that matches the filters (an export), not one page.
   * Refused above EXPORT_MAX_LINES: narrow the period or the account.
   */
  private async buildGeneralLedger(
    accountId: string,
    query: GeneralLedgerQueryDto,
    user: AuthenticatedUserContext,
    all: boolean,
  ): Promise<GeneralLedgerView> {
    this.assertRange(query.from, query.to);

    const account = await this.reportsRepository.findAccount(accountId);

    if (!account) {
      throw new NotFoundException({
        code: 'ACCOUNT_NOT_FOUND',
        message: 'Account was not found.',
      });
    }

    await this.access.assertRead(
      user,
      'acc.general-ledger.view',
      account.book_branch_id,
    );

    /* the same date policy as the trial balance: never past today */
    const end = await this.fiscalService.reportEnd(query.to, query.from);
    let page = query.page ?? 1;
    let limit = query.limit ?? 50;
    const closingMode = query.closing_mode ?? 'after_closing';
    const filters = {
      accountId,
      from: query.from,
      to: end.to,
      branchId: query.branch_id,
      excludeClosing: closingMode === 'before_closing',
    };

    /*
     * Opening balance, period totals and the page of lines come from one
     * snapshot: a posting during the request cannot split them apart.
     */
    const [openingSum, periodSum, rows] =
      await this.reportsRepository.readSnapshot(async (trx) => {
        const opening = query.from
          ? await this.reportsRepository.sumLedger(
              filters,
              { before: query.from },
              trx,
            )
          : { debit: '0', credit: '0', line_count: '0' };
        const period = await this.reportsRepository.sumLedger(
          filters,
          { from: query.from, to: end.to },
          trx,
        );
        const count = Number(period.line_count);

        if (all && count > EXPORT_MAX_LINES) {
          throw new UnprocessableEntityException({
            code: 'EXPORT_TOO_LARGE',
            message: `The export has ${count} lines (maximum ${EXPORT_MAX_LINES}). Narrow the period or pick a sub-account.`,
            lines: count,
            max: EXPORT_MAX_LINES,
          });
        }

        const lines: LedgerLineRow[] = [];

        if (all) {
          /* the same snapshot: the opening balance and every line agree */
          while (lines.length < count) {
            const chunk = await this.reportsRepository.findLedgerLines(
              filters,
              EXPORT_CHUNK,
              lines.length,
              trx,
            );

            if (chunk.length === 0) break;
            lines.push(...chunk);
          }
        } else {
          lines.push(
            ...(await this.reportsRepository.findLedgerLines(
              filters,
              limit,
              (page - 1) * limit,
              trx,
            )),
          );
        }

        return [opening, period, lines] as const;
      });

    if (all) {
      page = 1;
      limit = Math.max(rows.length, 1);
    }

    /*
     * Natural direction: +1 for debit-normal, −1 for credit-normal.
     */
    const sign = account.normal_balance === 'debit' ? 1 : -1;
    const natural = (net: Decimal): Decimal => net.times(sign);

    const openingNet = new Decimal(openingSum.debit).minus(openingSum.credit);
    const periodDebit = new Decimal(periodSum.debit);
    const periodCredit = new Decimal(periodSum.credit);
    const closingNet = openingNet.plus(periodDebit).minus(periodCredit);
    const sources = await this.resolveSources(
      rows,
      account.book_branch_id,
      user,
    );

    return {
      account,
      includes_sub_accounts: !account.is_postable,
      from: query.from ?? null,
      to: end.to,
      requested_to: end.requested_to,
      to_clamped: end.clamped,
      report_kind: query.branch_id ? 'branch_analysis' : 'book',
      closing_mode: closingMode,
      currency: await this.currencyOf(),
      branch_id: query.branch_id ?? null,
      opening_balance: natural(openingNet).toFixed(DP),
      opening_side: sideOfNet(openingNet),
      period_debit: periodDebit.toFixed(DP),
      period_credit: periodCredit.toFixed(DP),
      period_net: natural(periodDebit.minus(periodCredit)).toFixed(DP),
      closing_balance: natural(closingNet).toFixed(DP),
      closing_side: sideOfNet(closingNet),
      items: rows.map((row) => {
        const running = openingNet.plus(row.cumulative_net);
        const key = `${row.source_module ?? ''}|${row.source_event_id ?? ''}`;

        return {
          entry_id: row.entry_id,
          entry_number: row.entry_number,
          entry_date: row.entry_date,
          entry_type: row.entry_type,
          entry_status: row.entry_status,
          entry_description: row.entry_description,
          line_id: row.line_id,
          line_no: row.line_no,
          line_description: row.line_description,
          account_id: row.account_id,
          account_code: row.account_code,
          account_name: row.account_name,
          branch_id: row.branch_id,
          branch_name: row.branch_name,
          debit: row.debit,
          credit: row.credit,
          currency_code: row.currency_code,
          original_debit: row.original_debit,
          original_credit: row.original_credit,
          fx_rate: row.fx_rate,
          fx_is_stale: row.fx_is_stale,
          posted_at: row.posted_at,
          source_module: row.source_module,
          source_event_id: row.source_event_id,
          posting_group_id: row.posting_group_id,
          document_number: sources.get(key)?.number ?? null,
          source: sources.get(key) ?? null,
          counter: this.counterOf(row),
          entry_path: `/accounting/journal-entries/${row.entry_id}`,
          running_balance: natural(running).toFixed(DP),
          balance_side: sideOfNet(running),
        };
      }),
      total: Number(periodSum.line_count),
      page,
      limit,
    };
  }

  /*
   * The other side of the entry: one account, several (a compound
   * entry: open the entry to see all of them) or none. Never guessed.
   */
  private counterOf(row: LedgerLineRow): LedgerCounter {
    const count = Number(row.counter_count);

    if (count === 0) return { kind: 'none', count, account: null };

    if (count === 1 && row.counter_account_id) {
      return {
        kind: 'single',
        count,
        account: {
          id: row.counter_account_id,
          code: row.counter_code ?? '',
          name: row.counter_name ?? '',
        },
      };
    }

    return { kind: 'multiple', count, account: null };
  }

  /*
   * The documents behind a page of lines. A source that cannot be found
   * (deleted, or not known to this system) is still returned as a
   * reference with `available: false`; a failed lookup never fails the
   * ledger.
   */
  private async resolveSources(
    rows: LedgerLineRow[],
    bookBranchId: string,
    user: AuthenticatedUserContext,
  ): Promise<Map<string, LedgerSourceRef>> {
    const refs = new Map<string, { module: string; eventId: string }>();

    for (const row of rows) {
      if (!row.source_module || !row.source_event_id) continue;

      refs.set(`${row.source_module}|${row.source_event_id}`, {
        module: row.source_module,
        eventId: row.source_event_id,
      });
    }

    const result = new Map<string, LedgerSourceRef>();

    if (refs.size === 0) return result;

    const eventIds = [
      ...new Set(
        [...refs.values()]
          .map((ref) => ref.eventId)
          .filter((id) => UUID_PATTERN.test(id)),
      ),
    ];
    let found: Awaited<ReturnType<ReportsRepository['findSources']>> = [];

    try {
      found = await this.reportsRepository.findSources(eventIds);
    } catch (error) {
      this.logger.warn(
        `Ledger source lookup failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    for (const [key, ref] of refs) {
      const candidates = LEDGER_MODULE_TYPES[ref.module] ?? [];
      const row = candidates
        .map((type) =>
          found.find(
            (item) => item.type === type && item.ref_id === ref.eventId,
          ),
        )
        .find((item) => item !== undefined);
      const type = row ? LEDGER_SOURCE_TYPES[row.type] : undefined;

      if (!row || !type) {
        result.set(key, {
          module: ref.module,
          event_id: ref.eventId,
          type: null,
          number: null,
          available: false,
          path: null,
          permission: null,
          can_open: false,
        });
        continue;
      }

      result.set(key, {
        module: ref.module,
        event_id: ref.eventId,
        type: row.type,
        number: row.number,
        available: true,
        path: type.path(row.doc_id),
        permission: type.permission,
        can_open: isBranchInScope(
          this.access.scopeFor(user, type.permission),
          bookBranchId,
        ),
      });
    }

    return result;
  }

  /*
   * GET /accounting/trial-balance
   * Leaf totals from the ledger, rolled up to every parent account.
   */
  getTrialBalance(
    query: TrialBalanceQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<TrialBalanceView> {
    return this.buildTrialBalance(query, user, 'acc.trial-balance.view');
  }

  /*
   * One calculation for the trial balance and the ledger overview, so
   * the two can never disagree. `permission` is the one the caller's
   * route requires.
   */
  private async buildTrialBalance(
    query: TrialBalanceQueryDto,
    user: AuthenticatedUserContext,
    permission: string,
  ): Promise<TrialBalanceView> {
    this.assertRange(query.from, query.to);

    const bookId =
      query.book_branch_id ?? (await this.booksService.motherBranchId());

    await this.access.assertRead(user, permission, bookId);

    /* FR-ACC-012: a future date shows the books up to today only */
    const end = await this.fiscalService.reportEnd(query.to, query.from);
    const to = end.to;
    const from = query.from ?? BEGINNING;
    const closingMode = query.closing_mode ?? 'after_closing';
    const excludeClosing = closingMode === 'before_closing';
    /* where the fiscal year of `from` begins (to spot an unclosed year) */
    const yearStart =
      query.from && !excludeClosing
        ? await this.fiscalService.fiscalYearStart(query.from)
        : null;

    const [accounts, aggregates, beforeYear] =
      await this.reportsRepository.readSnapshot(async (trx) => {
        const accountRows = await this.reportsRepository.findAllAccounts(
          [bookId],
          trx,
        );
        const totalsRows = await this.reportsRepository.aggregateTrialBalance(
          {
            from,
            to,
            bookBranchId: bookId,
            branchId: query.branch_id,
            excludeClosing,
          },
          trx,
        );
        /* everything before the fiscal year of `from`: opening columns only */
        const carried = yearStart
          ? await this.reportsRepository.aggregateTrialBalance(
              {
                from: yearStart,
                to: yearStart,
                bookBranchId: bookId,
                branchId: query.branch_id,
              },
              trx,
            )
          : [];

        return [accountRows, totalsRows, carried] as const;
      });

    const nets = new Map<string, Net>();

    for (const row of aggregates) {
      const net: Net = {
        opening: new Decimal(row.opening_debit).minus(row.opening_credit),
        periodDebit: new Decimal(row.period_debit),
        periodCredit: new Decimal(row.period_credit),
      };

      nets.set(row.account_id, net);
    }

    this.rollUp(accounts, nets);

    const rows: TrialBalanceRow[] = accounts.map((account) => ({
      account_id: account.id,
      code: account.code,
      name: account.name,
      names: account.names ?? {},
      account_type: account.account_type,
      normal_balance: account.normal_balance,
      parent_account_id: account.parent_account_id,
      level: account.level,
      is_postable: account.is_postable,
      is_active: account.is_active,
      ...toAmounts(nets.get(account.id) ?? zeroNet()),
    }));

    const totals = this.sumColumns(
      aggregates.map((row) =>
        toAmounts({
          opening: new Decimal(row.opening_debit).minus(row.opening_credit),
          periodDebit: new Decimal(row.period_debit),
          periodCredit: new Decimal(row.period_credit),
        }),
      ),
    );

    const difference = new Decimal(totals.closing_debit).minus(
      totals.closing_credit,
    );

    const isAnalysis = Boolean(query.branch_id);
    const warnings = this.yearWarnings(accounts, beforeYear);

    return {
      from: query.from ?? null,
      to,
      requested_to: end.requested_to,
      to_clamped: end.clamped,
      book_branch_id: bookId,
      branch_id: query.branch_id ?? null,
      report_kind: isAnalysis ? 'branch_analysis' : 'book',
      closing_mode: closingMode,
      accounts: query.hide_zero
        ? rows.filter((row) => !this.isZeroRow(row))
        : rows,
      totals,
      is_balanced: difference.isZero(),
      balance_expected: !isAnalysis,
      balance_note: isAnalysis
        ? 'Branch analysis: only the lines tagged with this branch. An entry can carry lines of several branches, so debit and credit need not be equal. The trial balance of the book (no branch filter) is the one that must balance.'
        : null,
      difference: difference.toFixed(DP),
      warnings,
    };
  }

  /*
   * Income and expense accounts start every fiscal year at zero only if
   * the previous year was closed. Reports never zero them just because
   * a new year began: if a P&L account still has a balance from before
   * the year of `from`, say so.
   */
  private yearWarnings(
    accounts: ReportAccountRow[],
    beforeYear: {
      account_id: string;
      opening_debit: string;
      opening_credit: string;
    }[],
  ): ReportWarning[] {
    const statementOf = new Map(
      accounts.map((account) => [account.id, account.statement]),
    );
    const carried = beforeYear.some(
      (row) =>
        statementOf.get(row.account_id) === 'income_statement' &&
        !new Decimal(row.opening_debit).eq(row.opening_credit),
    );

    return carried
      ? [
          {
            code: 'PRIOR_YEAR_NOT_CLOSED',
            message:
              'Income or expense accounts still carry a balance from before this fiscal year. The previous year has not been closed, so those balances roll into this report.',
          },
        ]
      : [];
  }

  /*
   * GET /accounting/general-ledger
   * The first level of the ledger screen: every account of the book with
   * its opening balance, period debit / credit and closing balance (the
   * trial balance calculation, shown in each account's natural direction).
   * The row filters only choose what is shown; the totals stay those of
   * the whole book.
   */
  async getLedgerOverview(
    query: LedgerOverviewQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<LedgerOverviewView> {
    const view = await this.buildTrialBalance(
      {
        book_branch_id: query.book_branch_id,
        from: query.from,
        to: query.to,
        branch_id: query.branch_id,
        closing_mode: query.closing_mode,
      },
      user,
      'acc.general-ledger.view',
    );
    const search = query.search?.trim().toLowerCase();
    const includeHeaders = query.include_headers ?? true;
    const inCodeRange = (code: string): boolean =>
      (!query.code_from || code >= query.code_from) &&
      (!query.code_to ||
        code <= query.code_to ||
        code.startsWith(query.code_to));

    /* the whole book: the tree is read from it, whatever the filters */
    const childrenOf = new Map<string, number>();
    const byId = new Map(view.accounts.map((row) => [row.account_id, row]));

    for (const row of view.accounts) {
      if (row.parent_account_id) {
        childrenOf.set(
          row.parent_account_id,
          (childrenOf.get(row.parent_account_id) ?? 0) + 1,
        );
      }
    }

    const matched = view.accounts.filter(
      (row) =>
        (includeHeaders || row.is_postable) &&
        (!query.account_type || row.account_type === query.account_type) &&
        inCodeRange(row.code) &&
        (!search ||
          row.code.toLowerCase().includes(search) ||
          row.name.toLowerCase().includes(search)) &&
        !(query.hide_zero && this.isZeroRow(row)),
    );
    const keep = new Set(matched.map((row) => row.account_id));

    /*
     * A search keeps the parents of the matches, so the tree can still be
     * walked down to them (those rows have is_match = false).
     */
    if (search && includeHeaders) {
      for (const row of matched) {
        let parent = row.parent_account_id
          ? byId.get(row.parent_account_id)
          : undefined;

        while (parent && !keep.has(parent.account_id)) {
          keep.add(parent.account_id);
          parent = parent.parent_account_id
            ? byId.get(parent.parent_account_id)
            : undefined;
        }
      }
    }

    const matchIds = new Set(matched.map((row) => row.account_id));
    /* the same period, branch and closing mode follow into the account ledger */
    const qs = Object.entries({
      from: query.from,
      to: view.to,
      branch_id: query.branch_id,
      closing_mode: query.closing_mode,
    })
      .filter(([, value]) => Boolean(value))
      .map(([key, value]) => `${key}=${encodeURIComponent(String(value))}`)
      .join('&');

    const accounts: LedgerOverviewRow[] = view.accounts
      .filter((row) => keep.has(row.account_id))
      .map((row) => {
        const sign = row.normal_balance === 'debit' ? 1 : -1;
        const openingNet = new Decimal(row.opening_debit).minus(
          row.opening_credit,
        );
        const closingNet = new Decimal(row.closing_debit).minus(
          row.closing_credit,
        );
        const periodDebit = new Decimal(row.period_debit);
        const periodCredit = new Decimal(row.period_credit);
        const closingSide = sideOfNet(closingNet);
        const children = childrenOf.get(row.account_id) ?? 0;

        return {
          account_id: row.account_id,
          code: row.code,
          name: row.name,
          names: row.names ?? {},
          account_type: row.account_type,
          normal_balance: row.normal_balance,
          level: row.level,
          is_postable: row.is_postable,
          is_active: row.is_active,
          parent_account_id: row.parent_account_id,
          opening_balance: openingNet.times(sign).toFixed(DP),
          opening_side: sideOfNet(openingNet),
          period_debit: periodDebit.toFixed(DP),
          period_credit: periodCredit.toFixed(DP),
          period_net: periodDebit.minus(periodCredit).times(sign).toFixed(DP),
          closing_balance: closingNet.times(sign).toFixed(DP),
          closing_side: closingSide,
          is_reverse_balance:
            closingSide !== 'zero' && closingSide !== row.normal_balance,
          has_movement: !periodDebit.isZero() || !periodCredit.isZero(),
          has_children: children > 0,
          children_count: children,
          is_match: matchIds.has(row.account_id),
          ledger_path: `/accounting/general-ledger/${row.account_id}${qs ? `?${qs}` : ''}`,
        };
      });

    return {
      book_branch_id: view.book_branch_id,
      branch_id: view.branch_id,
      report_kind: view.report_kind,
      closing_mode: view.closing_mode,
      from: view.from,
      to: view.to,
      requested_to: view.requested_to,
      to_clamped: view.to_clamped,
      currency: await this.currencyOf(),
      accounts,
      total: accounts.length,
      counts: {
        all_accounts: view.accounts.length,
        zero_accounts: view.accounts.filter((row) => this.isZeroRow(row))
          .length,
        shown: accounts.length,
        hidden_by_filters: view.accounts.length - accounts.length,
      },
      totals: view.totals,
      is_balanced: view.is_balanced,
      balance_expected: view.balance_expected,
      balance_note: view.balance_note,
      difference: view.difference,
      warnings: view.warnings,
    };
  }

  private counterText(counter: LedgerCounter): string {
    if (counter.kind === 'single' && counter.account) {
      return `${counter.account.code} ${counter.account.name}`;
    }

    return counter.kind === 'multiple' ? `متعدد (${counter.count})` : '';
  }

  /*
   * The restaurant currency and how many decimals it shows (ISO 4217
   * minor units, e.g. JOD = 3). Not set or not recognised: the exact
   * stored precision, never a guess.
   */
  private async currencyOf(): Promise<ReportCurrency> {
    const code = await this.reportsRepository.baseCurrencyCode();

    if (!code) return { code: null, decimals: DP };

    try {
      const digits = new Intl.NumberFormat('en', {
        style: 'currency',
        currency: code,
      }).resolvedOptions().maximumFractionDigits;

      return { code, decimals: digits ?? DP };
    } catch {
      return { code, decimals: DP };
    }
  }

  /*
   * GET /accounting/general-ledger/export — the overview as CSV: every
   * account that matches the filters (the whole list, not a page).
   */
  async exportLedgerOverview(
    query: LedgerOverviewQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<{ filename: string; csv: string; rows: number }> {
    const view = await this.getLedgerOverview(query, user);
    const csv = toCsv(
      [
        'الرمز',
        'الحساب',
        'النوع',
        'المستوى',
        'رصيد أول المدة',
        'اتجاه أول المدة',
        'مدين الفترة',
        'دائن الفترة',
        'الرصيد الختامي',
        'اتجاه الرصيد',
        'رصيد عكس الطبيعة',
      ],
      view.accounts.map((row) => [
        row.code,
        row.name,
        row.account_type,
        row.level,
        csvAmount(row.opening_balance),
        row.opening_side,
        csvAmount(row.period_debit),
        csvAmount(row.period_credit),
        csvAmount(row.closing_balance),
        row.closing_side,
        row.is_reverse_balance ? 'نعم' : '',
      ]),
    );

    return {
      filename: `general-ledger-${view.from ?? 'start'}_${view.to}.csv`,
      csv,
      rows: view.accounts.length,
    };
  }

  /*
   * GET /accounting/general-ledger/:accountId/export — every movement of
   * the account that matches the filters, opening balance first.
   */
  async exportGeneralLedger(
    accountId: string,
    query: GeneralLedgerQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<{ filename: string; csv: string; rows: number }> {
    const view = await this.buildGeneralLedger(accountId, query, user, true);
    const opening: Array<string | number | null> = [
      '',
      '',
      '',
      'رصيد أول المدة',
      '',
      '',
      '',
      csvAmount(view.opening_balance),
      view.opening_side,
      '',
    ];
    const csv = toCsv(
      [
        'التاريخ',
        'رقم القيد',
        'المستند',
        'البيان',
        'الحساب المقابل',
        'المدين',
        'الدائن',
        'الرصيد الجاري',
        'اتجاه الرصيد',
        'الفرع',
      ],
      [
        opening,
        ...view.items.map((item) => [
          item.entry_date,
          item.entry_number,
          item.document_number,
          item.line_description ?? item.entry_description,
          this.counterText(item.counter),
          csvAmount(item.debit),
          csvAmount(item.credit),
          csvAmount(item.running_balance),
          item.balance_side,
          item.branch_name,
        ]),
        [
          '',
          '',
          '',
          'الإجمالي / الرصيد الختامي',
          '',
          csvAmount(view.period_debit),
          csvAmount(view.period_credit),
          csvAmount(view.closing_balance),
          view.closing_side,
          '',
        ],
      ],
    );

    return {
      filename: `ledger-${view.account.code}-${view.from ?? 'start'}_${view.to}.csv`,
      csv,
      rows: view.items.length,
    };
  }

  /*
   * ACC-ENT — GET /accounting/reports/consolidated
   * The mother's tree; under every account the amount of each entity
   * and the group total. Matching (ERP design):
   * - auto / semi / linked copy: by account number; an account a
   *   branch added shows under its category as "branch only";
   * - scratch: the mother account chosen for it, else its level-3 type.
   * 1108 (mother) and 2105 (branches) are intra-group: excluded from
   * the total, and each pair is checked.
   */
  async getConsolidated(
    query: ConsolidatedQueryDto,
  ): Promise<ConsolidatedView> {
    this.assertRange(query.from, query.to);

    const { to } = await this.fiscalService.reportEnd(query.to, query.from);
    const from = query.from ?? BEGINNING;
    const scope = query.ownership_scope ?? 'owned';
    const allBooks = (await this.booksService.listAll()).filter(
      (book) => book.initialized,
    );
    const mother = allBooks.find((book) => book.is_mother);

    if (!mother) {
      return {
        from: query.from ?? null,
        to,
        entities: [],
        accounts: [],
        checks: [],
        ownership_scope: scope,
      };
    }

    /*
     * O1 (FR-ORG-003): a franchise branch is not owned by the group.
     * owned (default) leaves the franchisees out; franchise shows only
     * them (plus the mother's receivable accounts of them); all shows
     * everything. A franchisee's current account with the mother is a
     * real receivable / payable, so it is never eliminated.
     */
    const contractRows = await this.reportsRepository.contractTypesByBranch(
      allBooks.map((book) => book.branch_id),
    );
    const contractOf = new Map(
      contractRows.map((row) => [row.id, row.contract_type]),
    );
    const contractTypeOf = (branchId: string): string =>
      contractOf.get(branchId) ?? 'company_owned';
    const franchiseIds = new Set(
      allBooks
        .filter(
          (book) =>
            !book.is_mother && contractTypeOf(book.branch_id) === 'franchise',
        )
        .map((book) => book.branch_id),
    );
    const books = allBooks.filter((book) => {
      if (book.is_mother || scope === 'all') return true;

      return scope === 'franchise'
        ? franchiseIds.has(book.branch_id)
        : !franchiseIds.has(book.branch_id);
    });
    const isEliminated = (account: ReportAccountRow): boolean =>
      (account.counterpart_branch_id !== null &&
        account.counterpart_branch_id !== undefined &&
        !franchiseIds.has(account.counterpart_branch_id)) ||
      (account.system_key === 'head_office_current' &&
        !franchiseIds.has(account.book_branch_id));

    const bookIds = books.map((book) => book.branch_id);
    const [accounts, nets] = await Promise.all([
      this.reportsRepository.findAllAccounts(bookIds),
      this.reportsRepository.netByAccount(bookIds, from, to),
    ]);
    const netOf = new Map(
      nets.map((row) => [row.account_id, new Decimal(row.net)]),
    );
    const motherAccounts = accounts.filter(
      (account) => account.book_branch_id === mother.branch_id,
    );
    const motherByCode = new Map(motherAccounts.map((a) => [a.code, a]));
    const motherByType = new Map(
      motherAccounts
        .filter((a) => a.level < 4 && a.type_code)
        .map((a) => [a.type_code as string, a]),
    );
    const bookOf = new Map(books.map((book) => [book.branch_id, book]));

    const nodes = new Map<string, ConsolidatedNode>();
    const columnNets = new Map<string, Map<string, Decimal>>();
    const totalNets = new Map<string, Decimal>();

    for (const account of motherAccounts) {
      nodes.set(account.id, {
        id: account.id,
        code: account.code,
        name: account.name,
        level: account.level,
        account_type: account.account_type,
        normal_balance: account.normal_balance,
        statement: account.statement ?? null,
        parent_id: account.parent_account_id,
        branch_only_of: null,
        eliminated: isEliminated(account),
        columns: {},
        total: '0.0000',
        children: [],
      });
    }

    const add = (
      nodeId: string,
      bookId: string,
      net: Decimal,
      eliminated: boolean,
    ) => {
      const columns = columnNets.get(nodeId) ?? new Map<string, Decimal>();

      columns.set(bookId, (columns.get(bookId) ?? new Decimal(0)).plus(net));
      columnNets.set(nodeId, columns);

      if (!eliminated) {
        totalNets.set(
          nodeId,
          (totalNets.get(nodeId) ?? new Decimal(0)).plus(net),
        );
      }
    };

    for (const account of accounts.filter((a) => a.level === 4)) {
      const net = netOf.get(account.id);

      if (!net || net.isZero()) continue;

      const book = bookOf.get(account.book_branch_id);

      if (!book) continue;

      const eliminated = isEliminated(account);

      if (
        book.is_mother &&
        scope === 'franchise' &&
        !(
          account.counterpart_branch_id &&
          franchiseIds.has(account.counterpart_branch_id)
        )
      ) {
        continue;
      }

      if (book.is_mother) {
        add(account.id, book.branch_id, net, eliminated);
        continue;
      }

      const byCode = book.mode !== 'scratch' || book.linked_to_mother;
      const target = byCode
        ? motherByCode.get(account.code)
        : account.mother_account_code
          ? motherByCode.get(account.mother_account_code)
          : undefined;

      if (target && target.level === 4) {
        add(target.id, book.branch_id, net, eliminated);
        continue;
      }

      /* an account of this branch only, under the matching category */
      const parentAccount = accounts.find(
        (a) => a.id === account.parent_account_id,
      );
      const category = byCode
        ? motherByCode.get(parentAccount?.code ?? '')
        : motherByType.get(account.type_code ?? '');
      const id = `${book.branch_id}:${account.id}`;

      nodes.set(id, {
        id,
        code: account.code,
        name: account.name,
        level: 4,
        account_type: account.account_type,
        normal_balance: account.normal_balance,
        statement: account.statement ?? null,
        parent_id: category?.id ?? null,
        branch_only_of: book.branch_id,
        eliminated,
        columns: {},
        total: '0.0000',
        children: [],
      });
      add(id, book.branch_id, net, eliminated);
    }

    /* roll up (deepest first) */
    const ordered = [...nodes.values()].sort((a, b) => b.level - a.level);

    for (const node of ordered) {
      if (!node.parent_id) continue;

      const parentId = node.parent_id;

      for (const [bookId, net] of columnNets.get(node.id) ?? []) {
        const columns = columnNets.get(parentId) ?? new Map<string, Decimal>();

        columns.set(bookId, (columns.get(bookId) ?? new Decimal(0)).plus(net));
        columnNets.set(parentId, columns);
      }

      const total = totalNets.get(node.id);

      if (total) {
        totalNets.set(
          parentId,
          (totalNets.get(parentId) ?? new Decimal(0)).plus(total),
        );
      }
    }

    const roots: ConsolidatedNode[] = [];

    for (const node of nodes.values()) {
      const sign = node.normal_balance === 'credit' ? -1 : 1;

      for (const book of books) {
        node.columns[book.branch_id] = (
          columnNets.get(node.id)?.get(book.branch_id) ?? new Decimal(0)
        )
          .times(sign)
          .toFixed(DP);
      }

      node.total = (totalNets.get(node.id) ?? new Decimal(0))
        .times(sign)
        .toFixed(DP);

      const parent = node.parent_id ? nodes.get(node.parent_id) : undefined;

      if (parent) parent.children.push(node);
      else roots.push(node);
    }

    const sortTree = (list: ConsolidatedNode[]) => {
      list.sort((a, b) => a.code.localeCompare(b.code));
      list.forEach((item) => sortTree(item.children));
    };

    sortTree(roots);

    return {
      from: query.from ?? null,
      to,
      entities: books.map((book) => ({
        branch_id: book.branch_id,
        branch_name: book.branch_name,
        is_mother: book.is_mother,
        mode: book.mode as string,
        linked_to_mother: book.linked_to_mother,
        contract_type: contractTypeOf(book.branch_id),
      })),
      accounts: roots,
      checks: this.currentChecks(books, accounts, netOf, mother.branch_id),
      ownership_scope: scope,
    };
  }

  /*
   * 1108-B in the mother must equal 2105 in branch B (debit vs credit).
   */
  private currentChecks(
    books: { branch_id: string; branch_name: string; is_mother: boolean }[],
    accounts: ReportAccountRow[],
    netOf: Map<string, Decimal>,
    motherId: string,
  ): ConsolidationCheck[] {
    return books
      .filter((book) => !book.is_mother)
      .map((book) => {
        const motherSide = accounts
          .filter(
            (a) =>
              a.book_branch_id === motherId &&
              a.counterpart_branch_id === book.branch_id,
          )
          .reduce((sum, a) => sum.plus(netOf.get(a.id) ?? 0), new Decimal(0));
        const branchSide = accounts
          .filter(
            (a) =>
              a.book_branch_id === book.branch_id &&
              a.system_key === 'head_office_current',
          )
          .reduce((sum, a) => sum.plus(netOf.get(a.id) ?? 0), new Decimal(0))
          .negated();
        const difference = motherSide.minus(branchSide);

        return {
          branch_id: book.branch_id,
          branch_name: book.branch_name,
          mother_balance: motherSide.toFixed(DP),
          branch_balance: branchSide.toFixed(DP),
          difference: difference.toFixed(DP),
          matched: difference.isZero(),
        };
      });
  }

  /*
   * Adds each account's net to all its ancestors (deepest first).
   */
  private rollUp(accounts: ReportAccountRow[], nets: Map<string, Net>): void {
    const byId = new Map(accounts.map((account) => [account.id, account]));
    const ordered = [...accounts].sort((a, b) => b.level - a.level);

    for (const account of ordered) {
      const net = nets.get(account.id);

      if (!net || !account.parent_account_id) {
        continue;
      }

      const parent = byId.get(account.parent_account_id);

      if (!parent) {
        continue;
      }

      const parentNet = nets.get(parent.id) ?? zeroNet();

      nets.set(parent.id, {
        opening: parentNet.opening.plus(net.opening),
        periodDebit: parentNet.periodDebit.plus(net.periodDebit),
        periodCredit: parentNet.periodCredit.plus(net.periodCredit),
      });
    }
  }

  private sumColumns(rows: TrialBalanceAmounts[]): TrialBalanceAmounts {
    const keys: (keyof TrialBalanceAmounts)[] = [
      'opening_debit',
      'opening_credit',
      'period_debit',
      'period_credit',
      'closing_debit',
      'closing_credit',
    ];

    const totals = Object.fromEntries(
      keys.map((key) => [
        key,
        rows
          .reduce((sum, row) => sum.plus(row[key]), new Decimal(0))
          .toFixed(DP),
      ]),
    );

    return totals as unknown as TrialBalanceAmounts;
  }

  private isZeroRow(row: TrialBalanceAmounts): boolean {
    return [
      row.opening_debit,
      row.opening_credit,
      row.period_debit,
      row.period_credit,
      row.closing_debit,
      row.closing_credit,
    ].every((value) => new Decimal(value).isZero());
  }

  private assertRange(from?: string, to?: string): void {
    for (const date of [from, to]) {
      if (date !== undefined && !isValidDate(date)) {
        throw new UnprocessableEntityException({
          code: 'INVALID_DATE',
          message: 'Dates must be real dates in YYYY-MM-DD format.',
        });
      }
    }

    if (from && to && from > to) {
      throw new UnprocessableEntityException({
        code: 'INVALID_DATE_RANGE',
        message: '`from` must be on or before `to`.',
      });
    }
  }
}
