import { Injectable, UnprocessableEntityException } from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';

import { OutputTaxLedgerService } from '../tax-ledger/output-tax-ledger.service';
import type {
  OutputTaxDocumentTypeTotal,
  OutputTaxRateRow,
  OutputTaxReconciliation,
  OutputTaxSummaryRow,
  OutputTaxTotals,
} from '../tax-ledger/output-tax-ledger.types';
import type { CalculatedReturn } from '../tax-returns/tax-return.types';
import { TaxReturnsService } from '../tax-returns/tax-returns.service';

import { declarationDoc, salesTaxDoc, salesTaxRows } from './hub-documents';
import type { HubQueryDto } from './report-hub.dto';
import type { HubLang, HubRun, SalesTaxHubRow } from './report-hub.types';

const PAGE_SIZE = 500;
const MAX_PAGES = 40;

export interface SalesTaxHubView {
  book_branch_id: string;
  branch_id: string | null;
  from: string;
  to: string;
  summary: OutputTaxSummaryRow[];
  by_rate: OutputTaxRateRow[];
  totals: OutputTaxTotals;
  by_document_type: OutputTaxDocumentTypeTotal[];
  reconciliation: OutputTaxReconciliation;
  documents_total: number;
  /* one row per document line */
  rows: SalesTaxHubRow[];
  /* more than MAX_PAGES pages of documents: the rows are cut, the totals are not */
  truncated: boolean;
}

export interface DeclarationSummaryView {
  form: string;
  from: string;
  to: string;
  book_branch_id: string | null;
  computed: CalculatedReturn;
  due_date_estimate: string;
  official_filing: false;
  notice: string;
  /* the saved draft / approved return this summary belongs to, when there is one */
  return_id: string | null;
  return_status: string | null;
}

function required(query: HubQueryDto): { from: string; to: string } {
  if (!query.from || !query.to) {
    throw new UnprocessableEntityException({
      code: 'PERIOD_REQUIRED',
      message: 'from and to are required.',
    });
  }

  return { from: query.from, to: query.to };
}

/*
 * R2_REPORT_COVERAGE: sales tax report and declaration summary. Both
 * reuse the existing tax data (output tax ledger and the internal tax
 * return calculator); nothing is recomputed here.
 */
@Injectable()
export class HubTaxService {
  constructor(
    private readonly outputLedger: OutputTaxLedgerService,
    private readonly taxReturns: TaxReturnsService,
  ) {}

  async salesTax(
    query: HubQueryDto,
    user: AuthenticatedUserContext,
    lang: HubLang,
  ): Promise<HubRun<SalesTaxHubView>> {
    const { from, to } = required(query);
    const base = {
      from,
      to,
      branch_id: query.branch_id,
      book_branch_id: query.book_branch_id,
      page_size: PAGE_SIZE,
    };
    const first = await this.outputLedger.report({ ...base, page: 1 }, user);
    const lines: SalesTaxHubRow[] = salesTaxRows(first);
    const pages = Math.min(
      MAX_PAGES,
      Math.ceil(first.documents.total / PAGE_SIZE),
    );

    for (let page = 2; page <= pages; page += 1) {
      const next = await this.outputLedger.report({ ...base, page }, user);

      lines.push(...salesTaxRows(next));
    }

    const data: SalesTaxHubView = {
      book_branch_id: first.book_branch_id,
      branch_id: first.branch_id,
      from: first.from,
      to: first.to,
      summary: first.summary,
      by_rate: first.by_rate,
      totals: first.totals,
      by_document_type: first.by_document_type,
      reconciliation: first.reconciliation,
      documents_total: first.documents.total,
      rows: lines,
      truncated: Math.ceil(first.documents.total / PAGE_SIZE) > MAX_PAGES,
    };

    return {
      data,
      doc: salesTaxDoc(first, lines, lang),
      branchId: first.branch_id,
      params: { from, to },
      reportCode: 'tax.sales_tax',
    };
  }

  async declarationSummary(
    query: HubQueryDto,
    user: AuthenticatedUserContext,
    lang: HubLang,
  ): Promise<HubRun<DeclarationSummaryView>> {
    const { from, to } = required(query);
    const form = query.form ?? 'JO_GST';
    const detail = await this.taxReturns.preview(
      {
        form,
        from,
        to,
        branch_id: query.branch_id,
        book_branch_id: query.book_branch_id,
      },
      user,
    );
    const data: DeclarationSummaryView = {
      form,
      from,
      to,
      book_branch_id:
        detail.return?.book_branch_id ?? query.book_branch_id ?? null,
      computed: detail.computed,
      due_date_estimate: detail.due_date_estimate,
      official_filing: detail.official_filing,
      notice: detail.notice,
      return_id: detail.return?.id ?? null,
      return_status: detail.return?.status ?? null,
    };

    return {
      data,
      doc: declarationDoc(detail.computed, { from, to, form }, lang),
      branchId: query.branch_id ?? null,
      params: { from, to, form },
      reportCode: 'tax.declaration_summary',
    };
  }
}
