import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { BookAccessService } from '../books/book-access.service';
import { BooksService } from '../books/books.service';
import { isValidDate } from '../fiscal/fiscal-calendar';
import { JournalEntriesService } from '../journal-entries/journal-entries.service';
import { PostingService } from '../journal-entries/posting.service';
import { MappingsService } from '../mappings/mappings.service';
import { FinancialStatementsService } from '../reports/financial-statements.service';

import type {
  IncomeTaxBookQueryDto,
  IncomeTaxInputDto,
  ListIncomeTaxReturnsQueryDto,
  UpdateIncomeTaxSettingsDto,
  VoidIncomeTaxReturnDto,
} from './dto/income-tax.dto';
import { computeIncomeTax } from './income-tax-calc';
import type { IncomeTaxAdjustment, IncomeTaxResult } from './income-tax-calc';
import { figuresOf, IncomeTaxRepository } from './income-tax.repository';
import type {
  IncomeTaxReturnRow,
  IncomeTaxSettings,
  IncomeTaxView,
} from './income-tax.types';

const VIEW = 'acc.trial-balance.view';
const WRITE = 'acc.period.update';
const APPROVE = 'acc.period.approve';
const SOURCE_MODULE = 'income_tax';

export interface IncomeTaxSettingsView {
  book_branch_id: string;
  income_tax_rate: string | null;
  national_contribution_rate: string | null;
  configured: boolean;
}

function resultOf(row: IncomeTaxReturnRow): IncomeTaxResult {
  return {
    accounting_profit: row.accounting_profit,
    additions_total: row.additions_total,
    deductions_total: row.deductions_total,
    taxable_before_losses: row.taxable_before_losses,
    loss_carried_forward: row.loss_carried_forward,
    loss_used: row.loss_used,
    taxable_profit: row.taxable_profit,
    loss_for_year: row.loss_for_year,
    loss_to_carry: row.loss_to_carry,
    income_tax_rate: row.income_tax_rate,
    income_tax: row.income_tax,
    national_contribution_rate: row.national_contribution_rate,
    national_contribution: row.national_contribution,
    total_tax: row.total_tax,
    advance_payments: row.advance_payments,
    net_payable: row.net_payable,
  };
}

/* D20: the names the frontend reads, next to the original ones (nothing renamed) */
function withAliases(result: IncomeTaxResult): IncomeTaxView['computed'] {
  return {
    ...result,
    add_backs: result.additions_total,
    deductions: result.deductions_total,
    profit_before_losses: result.taxable_before_losses,
    net_due: result.net_payable,
  };
}

/*
 * Income tax on the profit (an INTERNAL calculation, not a filing).
 * The accounting profit comes from the income statement of the book;
 * the accountant adds the figures the law changes (add-backs,
 * deductions, losses brought forward, advance payments). Approving a
 * return books   Dr income tax expense / Cr income tax payable (2102002)
 * at the end of the period; paying the tax is a payment voucher
 * («account» party, the payable account) and voiding reverses the entry.
 * The rates are settings of the book, not constants.
 */
@Injectable()
export class IncomeTaxService {
  constructor(
    private readonly repository: IncomeTaxRepository,
    private readonly booksService: BooksService,
    private readonly access: BookAccessService,
    private readonly statements: FinancialStatementsService,
    private readonly postingService: PostingService,
    private readonly mappings: MappingsService,
    private readonly journalEntries: JournalEntriesService,
  ) {}

  /*
   * What an approval books: debit expense / credit payable, with the real
   * account codes and names of the book (null accounts when not mapped yet).
   */
  private async previewOf(
    bookId: string,
    result: IncomeTaxResult,
    entryDate: string,
  ): Promise<IncomeTaxView['entry_preview']> {
    if (!new Decimal(result.total_tax).gt(0)) return null;

    const view = await this.mappings.getMappings(bookId);
    const of = (key: string) =>
      view.items.find((item) => item.mapping_key === key)?.account ?? null;
    const expense = of('income_tax_expense');
    const payable = of('income_tax_payable');

    return {
      debit_account_key: 'income_tax_expense',
      credit_account_key: 'income_tax_payable',
      amount: result.total_tax,
      entry_date: entryDate,
      lines: [
        {
          account_code: expense?.account_code ?? null,
          account_name: expense?.account_name ?? null,
          debit: result.total_tax,
          credit: '0.0000',
        },
        {
          account_code: payable?.account_code ?? null,
          account_name: payable?.account_name ?? null,
          debit: '0.0000',
          credit: result.total_tax,
        },
      ],
    };
  }

  /* ------------------------------ settings ------------------------ */

  async getSettings(
    query: IncomeTaxBookQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<IncomeTaxSettingsView> {
    const bookId = await this.bookFor(query.book_branch_id);

    await this.access.assertRead(user, VIEW, bookId);

    return this.settingsView(
      bookId,
      await this.repository.findSettings(bookId),
    );
  }

  async updateSettings(
    dto: UpdateIncomeTaxSettingsDto,
    user: AuthenticatedUserContext,
  ): Promise<IncomeTaxSettingsView> {
    const bookId = await this.bookFor(dto.book_branch_id);

    await this.assertWrite(user, WRITE, bookId);
    this.assertPercent(dto.income_tax_rate, 'income_tax_rate');

    const contribution = dto.national_contribution_rate ?? '0';

    this.assertPercent(contribution, 'national_contribution_rate');
    await this.repository.saveSettings(
      bookId,
      new Decimal(dto.income_tax_rate).toFixed(4),
      new Decimal(contribution).toFixed(4),
      user.claims.sub,
    );

    return this.settingsView(
      bookId,
      await this.repository.findSettings(bookId),
    );
  }

  /* ------------------------------ calculate / draft --------------- */

  /* the figures of a period, nothing saved */
  async calculate(
    dto: IncomeTaxInputDto,
    user: AuthenticatedUserContext,
  ): Promise<IncomeTaxView> {
    this.assertRange(dto.from, dto.to);

    const bookId = await this.bookFor(dto.book_branch_id);

    await this.access.assertRead(user, VIEW, bookId);

    const adjustments = this.adjustmentsOf(dto);
    const computed = await this.compute(bookId, dto, adjustments, user);

    return {
      book_branch_id: bookId,
      period_from: dto.from,
      period_to: dto.to,
      return: null,
      computed: withAliases(computed),
      adjustments,
      entry_preview: await this.previewOf(bookId, computed, dto.to),
    };
  }

  /* saves (or replaces) the draft of a period */
  async saveDraft(
    dto: IncomeTaxInputDto,
    user: AuthenticatedUserContext,
  ): Promise<IncomeTaxView> {
    this.assertRange(dto.from, dto.to);

    const bookId = await this.bookFor(dto.book_branch_id);

    await this.assertWrite(user, WRITE, bookId);

    const adjustments = this.adjustmentsOf(dto);
    const computed = await this.compute(bookId, dto, adjustments, user);
    const figures = figuresOf(computed, adjustments);
    const notes = dto.notes?.trim() || null;

    const id = await this.repository.transaction(async (trx) => {
      const overlapping = await this.repository.findOverlapping(
        bookId,
        dto.from,
        dto.to,
        trx,
      );
      const same = overlapping.find(
        (row) =>
          row.period_from === dto.from &&
          row.period_to === dto.to &&
          row.status === 'draft',
      );
      const others = overlapping.filter((row) => row.id !== same?.id);

      if (others.length > 0) {
        throw new ConflictException({
          code: 'INCOME_TAX_PERIOD_OVERLAPS',
          message:
            'Another income tax return (draft or approved) covers some of these days. Void it first.',
          returns: others.map((row) => ({
            id: row.id,
            period_from: row.period_from,
            period_to: row.period_to,
            status: row.status,
          })),
        });
      }

      if (same) {
        await this.repository.updateFigures(trx, same.id, figures, notes);

        return same.id;
      }

      return this.repository.insertDraft(
        trx,
        {
          book_branch_id: bookId,
          period_from: dto.from,
          period_to: dto.to,
          notes,
          created_by: user.claims.sub,
        },
        figures,
      );
    });

    return this.get(id, user);
  }

  /* ------------------------------ read ---------------------------- */

  async list(
    query: ListIncomeTaxReturnsQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<IncomeTaxReturnRow[]> {
    const bookId = await this.bookFor(query.book_branch_id);

    await this.access.assertRead(user, VIEW, bookId);

    return this.repository.list(bookId);
  }

  async get(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<IncomeTaxView> {
    const row = await this.mustFind(id);

    await this.access.assertRead(user, VIEW, row.book_branch_id);

    const computed = resultOf(row);

    return {
      book_branch_id: row.book_branch_id,
      period_from: row.period_from,
      period_to: row.period_to,
      return: row,
      computed: withAliases(computed),
      adjustments: row.adjustments,
      entry_preview: await this.previewOf(
        row.book_branch_id,
        computed,
        row.period_to,
      ),
    };
  }

  /* ------------------------------ approve / void ------------------ */

  /*
   * Recalculates with the ledger as it is now, then books the tax at
   * the end of the period. A zero tax books nothing.
   */
  async approve(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<IncomeTaxView> {
    const current = await this.mustFind(id);

    await this.assertWrite(user, APPROVE, current.book_branch_id);
    this.assertStatus(current, 'draft');

    const adjustments = current.adjustments;
    const computed = await this.compute(
      current.book_branch_id,
      {
        from: current.period_from,
        to: current.period_to,
        loss_carried_forward: current.loss_carried_forward,
        advance_payments: current.advance_payments,
      },
      adjustments,
      user,
    );
    const actorUserId = user.claims.sub;

    await this.repository.transaction(async (trx) => {
      const locked = await this.repository.lockById(id, trx);

      if (!locked) throw this.notFound();

      this.assertStatus(locked, 'draft');
      await this.repository.updateFigures(
        trx,
        id,
        figuresOf(computed, adjustments),
        locked.notes,
      );

      let entryId: string | null = null;

      if (new Decimal(computed.total_tax).gt(0)) {
        const bookId = locked.book_branch_id;
        const expense = await this.mappings.resolveAccountId(
          'income_tax_expense',
          bookId,
          trx,
        );
        const payable = await this.mappings.resolveAccountId(
          'income_tax_payable',
          bookId,
          trx,
        );
        const description = `Income tax ${locked.period_from} → ${locked.period_to}`;
        const entry = await this.postingService.postEntry(
          trx,
          {
            entry_date: locked.period_to,
            entry_type: 'manual',
            description,
            source_module: SOURCE_MODULE,
            source_event_id: locked.id,
            amounts_in: 'branch_currency',
            lines: [
              {
                account_id: expense,
                branch_id: bookId,
                debit: computed.total_tax,
                description,
              },
              {
                account_id: payable,
                branch_id: bookId,
                credit: computed.total_tax,
                description,
              },
            ],
          },
          actorUserId,
        );

        entryId = entry.id;
      }

      await this.repository.markApproved(trx, id, entryId, actorUserId);
    });

    return this.get(id, user);
  }

  /* reverses the entry of an approved return; the period can then be prepared again */
  async voidReturn(
    id: string,
    dto: VoidIncomeTaxReturnDto,
    user: AuthenticatedUserContext,
  ): Promise<IncomeTaxView> {
    const row = await this.mustFind(id);

    await this.assertWrite(user, APPROVE, row.book_branch_id);
    this.assertStatus(row, 'approved');

    const reason = dto.reason.trim();
    let reversalId: string | null = null;

    if (row.journal_entry_id) {
      try {
        const reversal = await this.journalEntries.reverseEntry(
          row.journal_entry_id,
          { reason },
          user,
        );

        reversalId = reversal.id;
      } catch (error) {
        /* an earlier try reversed it and failed afterwards: carry on */
        const code =
          error instanceof ConflictException
            ? (error.getResponse() as { code?: string }).code
            : undefined;

        if (code !== 'ENTRY_ALREADY_REVERSED') throw error;
      }
    }

    await this.repository.markVoided(id, reversalId, reason, user.claims.sub);

    return this.get(id, user);
  }

  /* ------------------------------ helpers ------------------------- */

  private async compute(
    bookId: string,
    input: {
      from: string;
      to: string;
      loss_carried_forward?: string;
      advance_payments?: string;
    },
    adjustments: IncomeTaxAdjustment[],
    user: AuthenticatedUserContext,
  ): Promise<IncomeTaxResult> {
    const settings = await this.repository.findSettings(bookId);

    if (!settings?.income_tax_rate) {
      throw new UnprocessableEntityException({
        code: 'INCOME_TAX_RATE_NOT_SET',
        message:
          'Set the income tax rate of this book first (PUT /accounting/income-tax/settings).',
        book_branch_id: bookId,
      });
    }

    const statement = await this.statements.getIncomeStatement(
      {
        book_branch_id: bookId,
        from: input.from,
        to: input.to,
        hide_zero: true,
      },
      user,
    );

    return computeIncomeTax({
      accounting_profit: statement.summary.net_income,
      adjustments,
      loss_carried_forward: input.loss_carried_forward ?? '0',
      advance_payments: input.advance_payments ?? '0',
      income_tax_rate: settings.income_tax_rate,
      national_contribution_rate: settings.national_contribution_rate,
    });
  }

  private adjustmentsOf(dto: IncomeTaxInputDto): IncomeTaxAdjustment[] {
    return (dto.adjustments ?? []).map((item) => ({
      kind: item.kind,
      label: item.label.trim(),
      amount: new Decimal(item.amount).toFixed(4),
    }));
  }

  private settingsView(
    bookId: string,
    settings: IncomeTaxSettings | null,
  ): IncomeTaxSettingsView {
    return {
      book_branch_id: bookId,
      income_tax_rate: settings?.income_tax_rate ?? null,
      national_contribution_rate: settings?.national_contribution_rate ?? null,
      configured: Boolean(settings?.income_tax_rate),
    };
  }

  private assertPercent(value: string, field: string): void {
    if (new Decimal(value).gt(100)) {
      throw new UnprocessableEntityException({
        code: 'INVALID_PERCENT',
        message: `${field} must be between 0 and 100.`,
      });
    }
  }

  private assertStatus(
    row: IncomeTaxReturnRow,
    expected: IncomeTaxReturnRow['status'],
  ): void {
    if (row.status !== expected) {
      throw new ConflictException({
        code: 'INCOME_TAX_INVALID_STATUS',
        message: `The return is ${row.status}; this action needs ${expected}.`,
        status: row.status,
      });
    }
  }

  private assertRange(from: string, to: string): void {
    if (!isValidDate(from) || !isValidDate(to) || from > to) {
      throw new UnprocessableEntityException({
        code: 'INVALID_DATE_RANGE',
        message: 'The period must be real dates with from on or before to.',
      });
    }
  }

  private async assertWrite(
    user: AuthenticatedUserContext,
    code: string,
    bookId: string,
  ): Promise<void> {
    const motherId = await this.booksService.motherBranchIdOrNull();

    this.access.assertWrite(user, code, bookId, motherId);
  }

  private async bookFor(requested: string | undefined): Promise<string> {
    return requested ?? (await this.booksService.motherBranchId());
  }

  private notFound(): NotFoundException {
    return new NotFoundException({
      code: 'INCOME_TAX_RETURN_NOT_FOUND',
      message: 'Income tax return was not found.',
    });
  }

  private async mustFind(id: string): Promise<IncomeTaxReturnRow> {
    const row = await this.repository.findById(id);

    if (!row) throw this.notFound();

    return row;
  }
}
