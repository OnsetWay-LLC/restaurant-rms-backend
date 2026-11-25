import { Injectable, UnprocessableEntityException } from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';

import { ReportOutputService } from '../../reports-registry/output/report-output.service';
import type {
  OutputFile,
  OutputFormat,
  ResolvedSource,
} from '../../reports-registry/output/output.types';
import type { PrintDocument } from '../../reports-registry/print/report-print.types';
import { FinancialStatementsService } from '../reports/financial-statements.service';
import { ReportsService } from '../reports/reports.service';
import type { LedgerLineView } from '../reports/reports.types';
import { JournalEntriesService } from '../journal-entries/journal-entries.service';
import type { JournalEntry } from '../journal-entries/journal-entries.types';

import {
  accountStatementDoc,
  balanceSheetDoc,
  cashFlowDoc,
  equityChangesDoc,
  incomeStatementDoc,
  journalDoc,
  ledgerOverviewDoc,
  trialBalanceDoc,
} from './hub-documents';
import { HubGlService } from './hub-gl.service';
import { HubTaxService } from './hub-tax.service';
import type { HubQueryDto } from './report-hub.dto';
import type { HubExportKey, HubLang, HubRun } from './report-hub.types';

const GL_PAGE = 200;
const GL_MAX_PAGES = 50;
const JE_PAGE = 100;
const JE_MAX_PAGES = 100;

function invalid(code: string, message: string): UnprocessableEntityException {
  return new UnprocessableEntityException({ code, message });
}

/* the shapes of the existing reports that the hub exports; JSON stays on their own routes */
export type HubRunAny = HubRun<unknown>;

/*
 * R2_REPORT_COVERAGE: one entry point for every report of the accounting
 * hub: the three new ones and the nine existing ones (which keep their
 * own JSON routes and gain the N3 output formats here).
 */
@Injectable()
export class ReportHubService {
  constructor(
    private readonly reports: ReportsService,
    private readonly statements: FinancialStatementsService,
    private readonly journal: JournalEntriesService,
    private readonly gl: HubGlService,
    private readonly tax: HubTaxService,
    private readonly output: ReportOutputService,
  ) {}

  langOf(query: HubQueryDto): HubLang {
    return query.lang ?? 'ar';
  }

  async run(
    key: HubExportKey,
    query: HubQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<HubRunAny> {
    const lang = this.langOf(query);

    switch (key) {
      case 'trial_balance_levels':
        return this.gl.trialBalanceByLevel(query, user, lang);
      case 'year_over_year':
        return this.gl.yearOverYear(query, user, lang);
      case 'post_closing_trial_balance':
        return this.gl.postClosing(query, user, lang);
      case 'sales_tax':
        return this.tax.salesTax(query, user, lang);
      case 'declaration_summary':
        return this.tax.declarationSummary(query, user, lang);
      case 'trial_balance': {
        const data = await this.reports.getTrialBalance(
          {
            book_branch_id: query.book_branch_id,
            from: query.from,
            to: query.to,
            branch_id: query.branch_id,
            closing_mode: query.closing_mode,
            hide_zero: query.hide_zero,
          },
          user,
        );

        return this.wrap(
          key,
          data,
          trialBalanceDoc(data, lang),
          data.branch_id,
          { from: query.from, to: data.to },
        );
      }
      case 'general_ledger': {
        const data = await this.reports.getLedgerOverview(
          {
            book_branch_id: query.book_branch_id,
            from: query.from,
            to: query.to,
            branch_id: query.branch_id,
            closing_mode: query.closing_mode,
            hide_zero: query.hide_zero,
          },
          user,
        );

        return this.wrap(
          key,
          data,
          ledgerOverviewDoc(data, lang),
          data.branch_id,
          { from: query.from, to: data.to },
        );
      }
      case 'account_statement':
        return this.accountStatement(query, user, lang);
      case 'income_statement': {
        const data = await this.statements.getIncomeStatement(
          {
            book_branch_id: query.book_branch_id,
            from: query.from,
            to: query.to,
            branch_id: query.branch_id,
            hide_zero: query.hide_zero,
          },
          user,
        );

        return this.wrap(
          key,
          data,
          incomeStatementDoc(data, lang),
          data.branch_id,
          { from: query.from, to: data.to },
        );
      }
      case 'balance_sheet': {
        const data = await this.statements.getBalanceSheet(
          {
            book_branch_id: query.book_branch_id,
            as_of: query.as_of ?? query.to,
            branch_id: query.branch_id,
            hide_zero: query.hide_zero,
          },
          user,
        );

        return this.wrap(
          key,
          data,
          balanceSheetDoc(data, lang),
          data.branch_id,
          { as_of: data.as_of },
        );
      }
      case 'cash_flow': {
        const period = this.period(query);
        const data = await this.statements.getCashFlow(
          {
            book_branch_id: query.book_branch_id,
            branch_id: query.branch_id,
            hide_zero: query.hide_zero,
            ...period,
          },
          user,
        );

        return this.wrap(
          key,
          data,
          cashFlowDoc(data, lang),
          data.branch_id,
          period,
        );
      }
      case 'equity_changes': {
        const period = this.period(query);
        const data = await this.statements.getEquityChanges(
          {
            book_branch_id: query.book_branch_id,
            branch_id: query.branch_id,
            hide_zero: query.hide_zero,
            ...period,
          },
          user,
        );

        return this.wrap(
          key,
          data,
          equityChangesDoc(data, lang),
          data.branch_id,
          period,
        );
      }
      default:
        return this.journalExport(query, user, lang);
    }
  }

  private period(query: HubQueryDto): { from: string; to: string } {
    if (!query.from || !query.to) {
      throw invalid('PERIOD_REQUIRED', 'from and to are required.');
    }

    return { from: query.from, to: query.to };
  }

  private wrap(
    key: HubExportKey,
    data: unknown,
    doc: PrintDocument,
    branchId: string | null,
    params: Record<string, unknown>,
  ): HubRunAny {
    return { data, doc, branchId, params, reportCode: `acc.${key}` };
  }

  private async accountStatement(
    query: HubQueryDto,
    user: AuthenticatedUserContext,
    lang: HubLang,
  ): Promise<HubRunAny> {
    if (!query.account_id) {
      throw invalid(
        'ACCOUNT_REQUIRED',
        'account_id is required for the account statement.',
      );
    }

    const base = {
      from: query.from,
      to: query.to,
      branch_id: query.branch_id,
      closing_mode: query.closing_mode,
    };
    const first = await this.reports.getGeneralLedger(
      query.account_id,
      { ...base, page: 1, limit: GL_PAGE },
      user,
    );
    const items: LedgerLineView[] = [...first.items];
    const pages = Math.min(GL_MAX_PAGES, Math.ceil(first.total / GL_PAGE));

    for (let page = 2; page <= pages; page += 1) {
      const next = await this.reports.getGeneralLedger(
        query.account_id,
        { ...base, page, limit: GL_PAGE },
        user,
      );

      items.push(...next.items);
    }

    const full = { ...first, items, page: 1, limit: items.length };
    const doc = accountStatementDoc(full, lang);

    if (first.total > items.length) {
      doc.note =
        lang === 'ar'
          ? 'الكشف مقتطع، ضيّق الفترة.'
          : 'Statement truncated, narrow the period.';
    }

    return this.wrap('account_statement', full, doc, first.branch_id, {
      account_id: query.account_id,
      from: query.from,
      to: first.to,
    });
  }

  private async journalExport(
    query: HubQueryDto,
    user: AuthenticatedUserContext,
    lang: HubLang,
  ): Promise<HubRunAny> {
    const base = {
      book_branch_id: query.book_branch_id,
      branch_id: query.branch_id,
      from: query.from,
      to: query.to,
      status: query.status,
      entry_type: query.entry_type,
      search: query.search,
    };
    const first = await this.journal.listEntries(
      { ...base, page: 1, limit: JE_PAGE },
      user,
    );
    const items: JournalEntry[] = [...first.items];
    const pages = Math.min(JE_MAX_PAGES, Math.ceil(first.total / JE_PAGE));

    for (let page = 2; page <= pages; page += 1) {
      const next = await this.journal.listEntries(
        { ...base, page, limit: JE_PAGE },
        user,
      );

      items.push(...next.items);
    }

    const full = { ...first, items, page: 1, limit: items.length };
    const doc = journalDoc(full, lang);

    doc.filters = [
      ...(query.from
        ? [{ label: lang === 'ar' ? 'من' : 'From', value: query.from }]
        : []),
      ...(query.to
        ? [{ label: lang === 'ar' ? 'إلى' : 'To', value: query.to }]
        : []),
    ];

    if (first.total > items.length) {
      doc.note =
        lang === 'ar'
          ? 'القائمة مقتطعة، ضيّق الفترة.'
          : 'List truncated, narrow the period.';
    }

    return this.wrap('journal', full, doc, query.branch_id ?? null, {
      from: query.from,
      to: query.to,
    });
  }

  /* any run in any N3 format (the file is recorded in rpt_exports by the writer) */
  async render(
    run: HubRunAny,
    format: OutputFormat,
    query: HubQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<OutputFile> {
    const doc: PrintDocument = query.orientation
      ? { ...run.doc, orientation: query.orientation }
      : run.doc;
    const source: ResolvedSource = {
      doc,
      extra: [],
      kind: 'report_run',
      reportCode: run.reportCode,
      branchId: run.branchId,
      params: run.params,
      runId: null,
    };

    return this.output.render(source, format, user, {
      autoprint: query.autoprint,
      allowHtmlFallback: query.allow_html_fallback,
    });
  }
}
