import { Injectable, UnprocessableEntityException } from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';

import { BookAccessService } from '../books/book-access.service';
import { BooksService } from '../books/books.service';
import { isValidDate } from '../fiscal/fiscal-calendar';
import { FinancialStatementsService } from '../reports/financial-statements.service';
import type { TaxReturnView } from '../reports/financial-statements.types';
import type { OutputLedgerFigures } from '../tax-returns/tax-return.types';

import type { OutputTaxLedgerQueryDto } from './dto/output-tax-ledger-query.dto';
import { buildLedger, toReturnFigures } from './output-tax-ledger.calc';
import { outputLedgerCsv } from './output-tax-ledger.csv';
import { OutputTaxLedgerRepository } from './output-tax-ledger.repository';
import type {
  ClassifiedOutputLine,
  OutputTaxLedgerView,
} from './output-tax-ledger.types';

/* the output ledger is read with the same permission as the trial balance and the tax return */
const VIEW = 'acc.trial-balance.view';
const DEFAULT_PAGE_SIZE = 100;

type Built = ReturnType<typeof buildLedger>;

@Injectable()
export class OutputTaxLedgerService {
  constructor(
    private readonly repository: OutputTaxLedgerRepository,
    private readonly statements: FinancialStatementsService,
    private readonly booksService: BooksService,
    private readonly access: BookAccessService,
  ) {}

  /* GET /accounting/tax-ledger/output */
  async report(
    query: OutputTaxLedgerQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<OutputTaxLedgerView> {
    const { bookId, vat, built } = await this.load(query, user);
    const page = query.page ?? 1;
    const pageSize = query.page_size ?? DEFAULT_PAGE_SIZE;

    return {
      book_branch_id: bookId,
      branch_id: query.branch_id ?? null,
      from: query.from,
      to: vat.to,
      summary: built.summary,
      by_rate: built.by_rate,
      totals: built.totals,
      by_document_type: built.by_document_type,
      reconciliation: built.reconciliation,
      documents: {
        items: built.documents.slice((page - 1) * pageSize, page * pageSize),
        total: built.documents.length,
        page,
        page_size: pageSize,
      },
    };
  }

  /* GET /accounting/tax-ledger/output?format=csv */
  async exportCsv(
    query: OutputTaxLedgerQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<{ filename: string; csv: string; rows: number }> {
    const { vat, built } = await this.load(query, user);
    const file = outputLedgerCsv({
      summary: built.summary,
      totals: built.totals,
      documents: built.documents,
      reconciliation: built.reconciliation,
    });

    return {
      filename: `output-tax-ledger-${query.from}_${vat.to}.csv`,
      csv: file.csv,
      rows: file.rows,
    };
  }

  /*
   * For the tax return: the figures of the sales boxes. The caller has
   * already checked the book permission and has the GL tax view.
   */
  async forReturn(
    bookId: string,
    branchId: string | undefined,
    vat: TaxReturnView,
  ): Promise<OutputLedgerFigures> {
    const built = await this.compute(bookId, branchId, vat.from, vat.to, vat);

    return toReturnFigures(
      built.classified,
      built.totals,
      built.reconciliation,
    );
  }

  /*
   * T2: the same figures plus the classified lines (tax group, rate, item,
   * quantity) the tax-return engine needs for the zero-rated / export /
   * non-taxable split and the special-tax tagging.
   */
  async forReturnWithLines(
    bookId: string,
    branchId: string | undefined,
    vat: TaxReturnView,
  ): Promise<{ figures: OutputLedgerFigures; lines: ClassifiedOutputLine[] }> {
    const built = await this.compute(bookId, branchId, vat.from, vat.to, vat);

    return {
      figures: toReturnFigures(
        built.classified,
        built.totals,
        built.reconciliation,
      ),
      lines: built.classified,
    };
  }

  /* ------------------------------ helpers ------------------------- */

  private async load(
    query: OutputTaxLedgerQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<{ bookId: string; vat: TaxReturnView; built: Built }> {
    if (
      !isValidDate(query.from) ||
      !isValidDate(query.to) ||
      query.from > query.to
    ) {
      throw new UnprocessableEntityException({
        code: 'INVALID_DATE_RANGE',
        message: 'The period must be real dates with from on or before to.',
      });
    }

    const bookId =
      query.book_branch_id ?? (await this.booksService.motherBranchId());

    await this.access.assertRead(user, VIEW, bookId);

    /* the GL side: output VAT accounts and their movement (also clamps `to` to today) */
    const vat = await this.statements.getTaxReturn(
      {
        book_branch_id: bookId,
        from: query.from,
        to: query.to,
        branch_id: query.branch_id,
      },
      user,
    );
    const built = await this.compute(
      bookId,
      query.branch_id,
      query.from,
      vat.to,
      vat,
    );

    return { bookId, vat, built };
  }

  private async compute(
    bookId: string,
    branchId: string | undefined,
    from: string,
    to: string,
    vat: TaxReturnView,
  ): Promise<Built> {
    const scope = {
      bookBranchId: bookId,
      from,
      to,
      branchId: branchId ?? null,
      outputAccountIds: vat.output_vat.accounts.map(
        (account) => account.account_id,
      ),
    };
    const [rows, bySource] = await Promise.all([
      this.repository.lines(scope),
      this.repository.glBySource(scope),
    ]);

    return buildLedger(rows, {
      accounts_mapped: scope.outputAccountIds.length > 0,
      output_vat_net: vat.output_vat.net,
      collected: vat.output_vat.collected,
      reductions: vat.output_vat.reductions,
      net_sales: vat.net_sales,
      by_source: bySource,
    });
  }
}
