import { Injectable, UnprocessableEntityException } from '@nestjs/common';
import Decimal from 'decimal.js';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { DatabaseService } from '../../../database/database.service';

import { BooksService } from '../books/books.service';
import { fiscalYearOf } from '../fiscal/fiscal-calendar';
import { FiscalService } from '../fiscal/fiscal.service';
import { ReportsService } from '../reports/reports.service';
import type {
  TrialBalanceRow,
  TrialBalanceView,
} from '../reports/reports.types';

import {
  pick,
  postClosingDoc,
  trialBalanceLevelsDoc,
  yearOverYearDoc,
} from './hub-documents';
import type { HubQueryDto } from './report-hub.dto';
import type {
  HubLang,
  HubRun,
  LevelRow,
  PostClosingRow,
  PostClosingTrialBalanceView,
  TrialBalanceByLevelView,
  YearOverYearRow,
  YearOverYearView,
} from './report-hub.types';

const APP = 'app';
const DP = 4;

interface StatementRow {
  id: string;
  statement: string;
}

interface CloseRow {
  status: string;
}

function invalid(code: string, message: string): UnprocessableEntityException {
  return new UnprocessableEntityException({ code, message });
}

/* the same day one year earlier / later (29 Feb clamps to 28 Feb) */
export function shiftYear(date: string, delta: number): string {
  const [y, m, d] = date.split('-').map(Number);
  const last = new Date(Date.UTC(y + delta, m, 0)).getUTCDate();
  const day = Math.min(d, last);

  return `${String(y + delta).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function dayBefore(date: string): string {
  const [y, m, d] = date.split('-').map(Number);

  return new Date(Date.UTC(y, m - 1, d - 1)).toISOString().slice(0, 10);
}

function sideAmount(
  debit: string,
  credit: string,
): { debit: Decimal; credit: Decimal } {
  const net = new Decimal(debit).minus(credit);

  return {
    debit: net.gt(0) ? net : new Decimal(0),
    credit: net.lt(0) ? net.negated() : new Decimal(0),
  };
}

function pct(change: Decimal, prior: Decimal): string | null {
  if (prior.isZero()) return null;

  return change
    .div(prior.abs())
    .times(100)
    .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
    .toFixed(2);
}

function nameMap(
  accounts: TrialBalanceRow[],
  lang: HubLang,
): Map<string, string> {
  return new Map(accounts.map((a) => [a.account_id, a.names[lang] ?? a.name]));
}

/*
 * R2_REPORT_COVERAGE: the three ledger-based hub reports that did not
 * exist (trial balance by level, year over year, post-closing trial
 * balance). Every figure comes from ReportsService.getTrialBalance, so
 * these reports can never disagree with the trial balance itself.
 */
@Injectable()
export class HubGlService {
  constructor(
    private readonly reports: ReportsService,
    private readonly fiscal: FiscalService,
    private readonly books: BooksService,
    private readonly databaseService: DatabaseService,
  ) {}

  private async statements(bookId: string): Promise<Map<string, string>> {
    const rows = await this.databaseService
      .getConnection()('acc_accounts')
      .withSchema(APP)
      .select<StatementRow[]>('id', 'statement')
      .where({ book_branch_id: bookId });

    return new Map(rows.map((r) => [r.id, r.statement]));
  }

  private parentIds(accounts: TrialBalanceRow[]): Set<string> {
    const parents = new Set<string>();

    for (const a of accounts) {
      if (a.parent_account_id) parents.add(a.parent_account_id);
    }

    return parents;
  }

  /* ------------------------ trial balance by level ----------------------- */

  async trialBalanceByLevel(
    query: HubQueryDto,
    user: AuthenticatedUserContext,
    lang: HubLang,
  ): Promise<HubRun<TrialBalanceByLevelView>> {
    const view: TrialBalanceView = await this.reports.getTrialBalance(
      {
        book_branch_id: query.book_branch_id,
        from: query.from,
        to: query.to,
        branch_id: query.branch_id,
        closing_mode: query.closing_mode,
        hide_zero: query.hide_zero ?? true,
      },
      user,
    );
    const maxLevel = view.accounts.reduce(
      (max, a) => Math.max(max, a.level),
      1,
    );
    const depth = Math.min(query.depth ?? 2, maxLevel);
    const parents = this.parentIds(view.accounts);
    const rows: LevelRow[] = [];
    let shownDebit = new Decimal(0);
    let shownCredit = new Decimal(0);

    for (const a of view.accounts) {
      if (a.level > depth) continue;

      const hasChildren = parents.has(a.account_id);
      const collapsed = hasChildren && a.level === depth;

      /* the rows that stop here (deepest level, or a leaf above it) add up to the book */
      if (!hasChildren || collapsed) {
        shownDebit = shownDebit.plus(a.closing_debit);
        shownCredit = shownCredit.plus(a.closing_credit);
      }

      rows.push({
        account_id: a.account_id,
        code: a.code,
        name: a.name,
        level: a.level,
        parent_account_id: a.parent_account_id,
        account_type: a.account_type,
        normal_balance: a.normal_balance,
        has_children: hasChildren,
        collapsed,
        opening_debit: a.opening_debit,
        opening_credit: a.opening_credit,
        period_debit: a.period_debit,
        period_credit: a.period_credit,
        closing_debit: a.closing_debit,
        closing_credit: a.closing_credit,
      });
    }

    const data: TrialBalanceByLevelView = {
      book_branch_id: view.book_branch_id,
      branch_id: view.branch_id,
      from: view.from,
      to: view.to,
      depth,
      max_level: maxLevel,
      rows,
      totals: { ...view.totals },
      shown_rows_closing_debit: shownDebit.toFixed(DP),
      shown_rows_closing_credit: shownCredit.toFixed(DP),
      is_balanced: view.is_balanced,
      difference: view.difference,
    };

    return {
      data,
      doc: trialBalanceLevelsDoc(data, lang, nameMap(view.accounts, lang)),
      branchId: view.branch_id,
      params: { from: query.from, to: view.to, depth },
      reportCode: 'acc.trial_balance_levels',
    };
  }

  /* ------------------------------ year over year ------------------------- */

  async yearOverYear(
    query: HubQueryDto,
    user: AuthenticatedUserContext,
    lang: HubLang,
  ): Promise<HubRun<YearOverYearView>> {
    if (!query.from || !query.to) {
      throw invalid(
        'PERIOD_REQUIRED',
        'from and to are required for the year over year comparison.',
      );
    }

    const base = {
      book_branch_id: query.book_branch_id,
      branch_id: query.branch_id,
      closing_mode: query.closing_mode,
      hide_zero: false,
    };
    const current = await this.reports.getTrialBalance(
      { ...base, from: query.from, to: query.to },
      user,
    );
    const priorFrom = shiftYear(query.from, -1);
    const priorTo = shiftYear(current.to, -1);
    const prior = await this.reports.getTrialBalance(
      { ...base, from: priorFrom, to: priorTo },
      user,
    );
    const statements = await this.statements(current.book_branch_id);
    const priorById = new Map(prior.accounts.map((a) => [a.account_id, a]));
    const parents = this.parentIds(current.accounts);
    const hideZero = query.hide_zero ?? true;
    const maxLevel = current.accounts.reduce(
      (max, a) => Math.max(max, a.level),
      1,
    );
    const depth = Math.min(query.depth ?? maxLevel, maxLevel);
    const rows: YearOverYearRow[] = [];
    let resultCurrent = new Decimal(0);
    let resultPrior = new Decimal(0);

    const figure = (
      a: TrialBalanceRow,
      basis: 'period' | 'closing',
    ): Decimal => {
      const debit = new Decimal(
        basis === 'period' ? a.period_debit : a.closing_debit,
      );
      const credit = new Decimal(
        basis === 'period' ? a.period_credit : a.closing_credit,
      );

      return a.normal_balance === 'debit'
        ? debit.minus(credit)
        : credit.minus(debit);
    };

    for (const a of current.accounts) {
      const isPnl = statements.get(a.account_id) === 'income_statement';
      const basis: 'period' | 'closing' = isPnl ? 'period' : 'closing';
      const before = priorById.get(a.account_id);
      const now = figure(a, basis);
      const then = before ? figure(before, basis) : new Decimal(0);

      if (isPnl && !parents.has(a.account_id)) {
        /* credit minus debit: revenue adds, expense subtracts */
        const sign = a.normal_balance === 'credit' ? 1 : -1;

        resultCurrent = resultCurrent.plus(now.times(sign));
        resultPrior = resultPrior.plus(then.times(sign));
      }

      if (a.level > depth) continue;
      if (hideZero && now.isZero() && then.isZero()) continue;

      const change = now.minus(then);

      rows.push({
        account_id: a.account_id,
        code: a.code,
        name: a.name,
        level: a.level,
        parent_account_id: a.parent_account_id,
        account_type: a.account_type,
        normal_balance: a.normal_balance,
        basis,
        current: now.toFixed(DP),
        prior: then.toFixed(DP),
        change: change.toFixed(DP),
        change_pct: pct(change, then),
      });
    }

    const resultChange = resultCurrent.minus(resultPrior);
    const data: YearOverYearView = {
      book_branch_id: current.book_branch_id,
      branch_id: current.branch_id,
      current_period: { from: query.from, to: current.to },
      prior_period: { from: priorFrom, to: priorTo },
      depth,
      rows,
      net_result: {
        current: resultCurrent.toFixed(DP),
        prior: resultPrior.toFixed(DP),
        change: resultChange.toFixed(DP),
        change_pct: pct(resultChange, resultPrior),
      },
    };

    return {
      data,
      doc: yearOverYearDoc(data, lang, nameMap(current.accounts, lang)),
      branchId: current.branch_id,
      params: { from: query.from, to: current.to, depth },
      reportCode: 'acc.year_over_year',
    };
  }

  /* ------------------------- post-closing trial balance ------------------ */

  async postClosing(
    query: HubQueryDto,
    user: AuthenticatedUserContext,
    lang: HubLang,
  ): Promise<HubRun<PostClosingTrialBalanceView>> {
    const settings = await this.fiscal.getSettings();
    const startMonth = settings.fiscal_year_start_month;

    if (!startMonth) {
      throw invalid(
        'FISCAL_YEAR_NOT_CONFIGURED',
        'Set the fiscal year start month in the accounting settings first.',
      );
    }

    let asOf = query.as_of;

    if (!asOf) {
      const today = await this.fiscal.today();
      const thisYearStart = await this.fiscal.fiscalYearStart(today);

      if (!thisYearStart) {
        throw invalid(
          'FISCAL_YEAR_NOT_CONFIGURED',
          'Set the fiscal year start month in the accounting settings first.',
        );
      }

      /* default: the last day of the previous fiscal year */
      asOf = dayBefore(thisYearStart);
    }

    const bookId = query.book_branch_id ?? (await this.books.motherBranchId());
    const view = await this.reports.getTrialBalance(
      {
        book_branch_id: bookId,
        to: asOf,
        branch_id: query.branch_id,
        closing_mode: query.closing_mode ?? 'after_closing',
        hide_zero: false,
      },
      user,
    );
    const statements = await this.statements(bookId);
    const parents = this.parentIds(view.accounts);
    const hideZero = query.hide_zero ?? true;
    const rows: PostClosingRow[] = [];
    let totalDebit = new Decimal(0);
    let totalCredit = new Decimal(0);
    let pnlRemaining = new Decimal(0);

    for (const a of view.accounts) {
      const side = sideAmount(a.closing_debit, a.closing_credit);
      const isLeaf = !parents.has(a.account_id);
      const statement = statements.get(a.account_id);

      if (statement === 'income_statement') {
        if (isLeaf)
          pnlRemaining = pnlRemaining.plus(side.debit).minus(side.credit);

        continue;
      }

      if (isLeaf) {
        totalDebit = totalDebit.plus(side.debit);
        totalCredit = totalCredit.plus(side.credit);
      }

      if (hideZero && side.debit.isZero() && side.credit.isZero()) continue;

      rows.push({
        account_id: a.account_id,
        code: a.code,
        name: a.name,
        level: a.level,
        parent_account_id: a.parent_account_id,
        account_type: a.account_type,
        normal_balance: a.normal_balance,
        is_postable: a.is_postable,
        debit: side.debit.toFixed(DP),
        credit: side.credit.toFixed(DP),
      });
    }

    const fiscalYear = fiscalYearOf(asOf, startMonth);
    const closeRow = await this.databaseService
      .getConnection()('acc_fiscal_year_closes')
      .withSchema(APP)
      .select<CloseRow[]>('status')
      .where({ book_branch_id: bookId, fiscal_year: fiscalYear })
      .orderBy('generation', 'desc')
      .first();
    const yearClosed = closeRow?.status === 'closed';
    const difference = totalDebit.minus(totalCredit);
    const warnings: { code: string; message: string }[] = [];

    if (!difference.isZero()) {
      warnings.push({
        code: 'YEAR_NOT_CLOSED',
        message: pick(
          lang,
          'الميزان غير متوازن: ما زالت أرصدة الإيرادات والمصروفات مفتوحة، أي أن السنة لم تُقفل.',
          'Out of balance: income and expense accounts still carry balances, so the year is not closed.',
        ),
      });
    } else if (!yearClosed) {
      warnings.push({
        code: 'NO_CLOSE_RECORD',
        message: pick(
          lang,
          'الميزان متوازن لكن لا يوجد إقفال معتمد لهذه السنة المالية.',
          'The balance sheet accounts balance but this fiscal year has no approved closing.',
        ),
      });
    }

    const data: PostClosingTrialBalanceView = {
      book_branch_id: bookId,
      branch_id: view.branch_id,
      as_of: asOf,
      fiscal_year: fiscalYear,
      year_closed: yearClosed,
      rows,
      total_debit: totalDebit.toFixed(DP),
      total_credit: totalCredit.toFixed(DP),
      difference: difference.toFixed(DP),
      is_balanced: difference.isZero(),
      pnl_remaining: pnlRemaining.toFixed(DP),
      warnings,
    };

    return {
      data,
      doc: postClosingDoc(data, lang, nameMap(view.accounts, lang)),
      branchId: view.branch_id,
      params: { as_of: asOf },
      reportCode: 'acc.post_closing_tb',
    };
  }
}
