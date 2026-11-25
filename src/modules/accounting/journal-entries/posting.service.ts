import { randomUUID } from 'node:crypto';

import { Injectable, UnprocessableEntityException } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import {
  MAX_MONEY_AMOUNT,
  MAX_MONEY_TOTAL,
  amountOutOfRange,
} from '../../../common/validation/money-limit';
import { BooksService } from '../books/books.service';
import { PostingDimensionsHook } from '../cost-centers/posting-dimensions.hook';
import { FiscalService } from '../fiscal/fiscal.service';
import { FxRatesService } from '../fx/fx-rates.service';
import { FxRepository } from '../fx/fx.repository';
import { MappingsService } from '../mappings/mappings.service';

import { JournalEntriesRepository } from './journal-entries.repository';

import type {
  JournalEntry,
  PostingAccountRow,
  PostEntryInput,
  PostingLineInput,
  ValidatedLine,
  ValidatedLines,
} from './journal-entries.types';

const MAX_DECIMALS = 4;

function toAmount(
  value: string | number | undefined,
  lineIndex: number,
): Decimal {
  if (value === undefined || value === '') {
    return new Decimal(0);
  }

  let amount: Decimal;

  try {
    amount = new Decimal(value);
  } catch {
    throw invalidLine(lineIndex, 'Amount is not a number.');
  }

  if (!amount.isFinite() || amount.lt(0)) {
    throw invalidLine(lineIndex, 'Amounts cannot be negative.');
  }

  if (amount.decimalPlaces() > MAX_DECIMALS) {
    throw invalidLine(lineIndex, 'Amounts allow at most 4 decimal places.');
  }

  if (amount.gt(MAX_MONEY_AMOUNT)) {
    throw amountOutOfRange('Line amount', { line_index: lineIndex });
  }

  return amount;
}

function invalidLine(
  lineIndex: number,
  message: string,
): UnprocessableEntityException {
  return new UnprocessableEntityException({
    code: 'INVALID_JOURNAL_LINE',
    message,
    line_index: lineIndex,
  });
}

/*
 * FR-ACC-004 — the single place that writes posted journal entries.
 * FR-ACC-008 — balance and line validation for every entry.
 *
 * Project adaptation: called in-process inside the caller's
 * transaction (no BullMQ queue yet), so a failed posting rolls back the
 * business operation that caused it.
 */
@Injectable()
export class PostingService {
  constructor(
    private readonly journalEntriesRepository: JournalEntriesRepository,
    private readonly fiscalService: FiscalService,
    private readonly fxRates: FxRatesService,
    private readonly fxRepository: FxRepository,
    private readonly mappingsService: MappingsService,
    private readonly booksService: BooksService,
    private readonly dimensionsHook: PostingDimensionsHook,
  ) {}

  /*
   * Creates posted entries directly (automatic entries and reversals).
   * Idempotent on (source_module, source_event_id) — BR-ACC-06.
   *
   * ACC-ENT: every account belongs to one book. Lines of several books
   * become one entry per book, balanced through the current accounts
   * (branch: 2105 جاري المركز · mother: 1108 جاري الفرع) and linked by
   * posting_group_id. Returns the entry of the first line's book.
   */
  async postEntry(
    trx: Knex.Transaction,
    input: PostEntryInput,
    actorUserId: string | null,
    options: {
      skipAccountChecks?: boolean;
      /* set only by the year-close service (see FiscalService) */
      officialClose?: { closeId: string; action: 'close' | 'reopen' };
    } = {},
  ): Promise<JournalEntry> {
    if (input.source_module && input.source_event_id) {
      const existing = await this.journalEntriesRepository.findBySource(
        trx,
        input.source_module,
        input.source_event_id,
      );

      if (existing) {
        return existing;
      }
    }

    const validated = await this.validateLines(trx, input.lines, options);
    const period = await this.fiscalService.assertDatePostable(
      trx,
      input.entry_date,
      { bookIds: validated.books, officialClose: options.officialClose },
    );
    const perBook = await this.splitByBook(trx, validated);
    const groupId =
      perBook.size > 1 ? randomUUID() : (input.posting_group_id ?? null);
    const primaryBook = validated.books[0];
    let primary: JournalEntry | undefined;

    for (const [bookId, lines] of perBook) {
      const book = await this.booksService.getBook(bookId, trx);

      await this.mappingsService.assertReady(trx, book);

      const bookLines: ValidatedLines = {
        lines: lines.map((line, index) => ({ ...line, line_no: index + 1 })),
        total: lines
          .reduce((sum, line) => sum.plus(line.debit), new Decimal(0))
          .toFixed(MAX_DECIMALS),
        books: [bookId],
      };
      const fx = await this.applyFx(trx, input, bookLines, bookId);

      const entry = await this.journalEntriesRepository.insertEntry(trx, {
        entry_number: await this.journalEntriesRepository.nextEntryNumber(
          trx,
          input.entry_date,
        ),
        entry_date: input.entry_date,
        period_id: period.id,
        entry_type: input.entry_type,
        status: 'posted',
        description: input.description ?? null,
        source_module: input.source_module ?? null,
        source_event_id: input.source_event_id ?? null,
        reverses_entry_id: input.reverses_entry_id ?? null,
        total_debit: bookLines.total,
        total_credit: bookLines.total,
        has_fx: fx.has_fx,
        fx_is_stale: fx.fx_is_stale,
        book_branch_id: bookId,
        posting_group_id: groupId,
        created_by: actorUserId,
        posted_at: trx.fn.now(),
        posted_by: actorUserId,
      });

      await this.journalEntriesRepository.insertLines(
        trx,
        entry.id,
        bookLines.lines,
      );
      /* Z1_GLUE: default cost centres at posting time (switch auto_cost_center_tagging) */
      await this.dimensionsHook.afterEntryInserted(trx, entry.id, actorUserId);

      if (bookId === primaryBook) primary = entry;
    }

    return primary as JournalEntry;
  }

  /*
   * One balanced set of lines per book. A branch book's net is closed
   * on its 2105 account; the mother takes the opposite on that
   * branch's 1108 account (branch ↔ branch goes through the mother).
   */
  private async splitByBook(
    trx: Knex.Transaction,
    validated: ValidatedLines,
  ): Promise<Map<string, ValidatedLine[]>> {
    const perBook = new Map<string, ValidatedLine[]>();

    validated.lines.forEach((line, index) => {
      const bookId = validated.books[index];

      perBook.set(bookId, [...(perBook.get(bookId) ?? []), line]);
    });

    if (perBook.size === 1) return perBook;

    const motherId = await this.booksService.motherBranchId(trx);
    const hub: ValidatedLine[] = perBook.get(motherId) ?? [];

    for (const [bookId, lines] of perBook) {
      if (bookId === motherId) continue;

      const net = lines.reduce(
        (sum, line) => sum.plus(line.debit).minus(line.credit),
        new Decimal(0),
      );

      if (net.isZero()) continue;

      const amount = net.abs().toFixed(MAX_DECIMALS);
      const branchSide = net.isPositive() ? 'credit' : 'debit';
      const motherSide = net.isPositive() ? 'debit' : 'credit';
      const headOffice = await this.mappingsService.resolveAccountId(
        'head_office_current',
        bookId,
        trx,
      );
      const branchCurrent = await this.booksService.motherCurrentAccount(
        trx,
        bookId,
      );

      lines.push(this.hubLine(headOffice, bookId, branchSide, amount));
      hub.push(this.hubLine(branchCurrent.id, bookId, motherSide, amount));
    }

    perBook.set(motherId, hub);

    return perBook;
  }

  private hubLine(
    accountId: string,
    branchId: string,
    side: 'debit' | 'credit',
    amount: string,
  ): ValidatedLine {
    return {
      line_no: 0,
      account_id: accountId,
      branch_id: branchId,
      debit: side === 'debit' ? amount : '0.0000',
      credit: side === 'credit' ? amount : '0.0000',
      description: 'Inter-entity current account',
      currency_code: null,
      original_debit: null,
      original_credit: null,
      fx_rate: null,
      fx_snapshot_id: null,
    };
  }

  /*
   * FR-ACC-008 / BR-ACC-08:
   * - at least 2 lines;
   * - each line has exactly one positive amount (max 4 decimals);
   * - accounts exist, are active and postable (leaf);
   * - branches exist;
   * - total debit = total credit exactly (no tolerance).
   */
  async validateLines(
    trx: Knex.Transaction,
    lines: PostingLineInput[],
    options: { skipAccountChecks?: boolean } = {},
  ): Promise<ValidatedLines> {
    if (lines.length < 2) {
      throw new UnprocessableEntityException({
        code: 'JOURNAL_ENTRY_REQUIRES_MIN_TWO_LINES',
        message: 'A journal entry needs at least two lines.',
      });
    }

    let totalDebit = new Decimal(0);
    let totalCredit = new Decimal(0);

    const parsed = lines.map((line, index) => {
      const debit = toAmount(line.debit, index);
      const credit = toAmount(line.credit, index);

      if (debit.gt(0) === credit.gt(0)) {
        throw invalidLine(
          index,
          'Each line needs either a debit or a credit amount (not both).',
        );
      }

      totalDebit = totalDebit.plus(debit);
      totalCredit = totalCredit.plus(credit);

      return { line, index, debit, credit };
    });

    if (totalDebit.gt(MAX_MONEY_TOTAL) || totalCredit.gt(MAX_MONEY_TOTAL)) {
      throw amountOutOfRange('Entry total');
    }

    const books = await this.assertAccounts(
      trx,
      lines,
      options.skipAccountChecks ?? false,
    );
    await this.assertBranches(trx, lines);

    if (!totalDebit.eq(totalCredit)) {
      throw new UnprocessableEntityException({
        code: 'JOURNAL_ENTRY_UNBALANCED',
        message: 'Total debit must equal total credit.',
        total_debit: totalDebit.toFixed(MAX_DECIMALS),
        total_credit: totalCredit.toFixed(MAX_DECIMALS),
        difference: totalDebit.minus(totalCredit).toFixed(MAX_DECIMALS),
      });
    }

    return {
      total: totalDebit.toFixed(MAX_DECIMALS),
      books,
      lines: parsed.map(({ line, index, debit, credit }) => ({
        line_no: index + 1,
        account_id: line.account_id,
        /* the branch of the line (currency / cost centre) — its book by default */
        branch_id: line.branch_id ?? books[index] ?? null,
        debit: debit.toFixed(MAX_DECIMALS),
        credit: credit.toFixed(MAX_DECIMALS),
        description: line.description?.trim() || null,
        currency_code: line.currency_code ?? null,
        original_debit: line.original_debit ?? null,
        original_credit: line.original_credit ?? null,
        fx_rate: line.fx_rate ?? null,
        fx_snapshot_id: line.fx_snapshot_id ?? null,
      })),
    };
  }

  /*
   * ACC-FX — amounts in a branch currency are converted to the
   * restaurant currency at the rate of entry_date (a snapshot is kept
   * per currency). Rounding: the difference goes to the largest
   * converted line; a real difference (mixed currencies, e.g. a
   * transfer between countries) goes to the fx_gain_loss account.
   * Mutates `validated` (lines and total).
   */
  private async applyFx(
    trx: Knex.Transaction,
    input: PostEntryInput,
    validated: ValidatedLines,
    bookId: string,
  ): Promise<{ has_fx: boolean; fx_is_stale: boolean }> {
    if (input.precomputed_fx) return input.precomputed_fx;

    if (input.amounts_in !== 'branch_currency') {
      return { has_fx: false, fx_is_stale: false };
    }

    const base = await this.fxRepository.baseCurrency(trx);
    const currencies = await this.fxRepository.branchCurrencyMap(trx, [
      ...new Set(
        validated.lines.flatMap((line) =>
          line.branch_id ? [line.branch_id] : [],
        ),
      ),
    ]);
    const snapshots = new Map<
      string,
      { id: string; rate: string; is_stale: boolean }
    >();
    const converted: ValidatedLine[] = [];
    let stale = false;

    for (const line of validated.lines) {
      const currency = line.branch_id
        ? currencies.get(line.branch_id)
        : undefined;

      if (!currency || currency === base) continue;

      let snapshot = snapshots.get(currency);

      if (!snapshot) {
        snapshot = await this.fxRates.snapshot(
          trx,
          currency,
          base,
          input.entry_date,
        );
        snapshots.set(currency, snapshot);
      }

      stale = stale || snapshot.is_stale;

      const toBase = (value: string) =>
        new Decimal(value)
          .mul(snapshot.rate)
          .toDecimalPlaces(MAX_DECIMALS, Decimal.ROUND_HALF_UP);

      line.currency_code = currency;
      line.original_debit = line.debit;
      line.original_credit = line.credit;
      line.fx_rate = snapshot.rate;
      line.fx_snapshot_id = snapshot.id;
      line.debit = toBase(line.debit).toFixed(MAX_DECIMALS);
      line.credit = toBase(line.credit).toFixed(MAX_DECIMALS);
      converted.push(line);
    }

    if (converted.length === 0) return { has_fx: false, fx_is_stale: false };

    const sum = (key: 'debit' | 'credit') =>
      validated.lines.reduce(
        (total, line) => total.plus(line[key]),
        new Decimal(0),
      );
    const difference = sum('debit').minus(sum('credit'));

    if (!difference.isZero()) {
      /* half a unit of the 4th decimal per converted line at most */
      const rounding = new Decimal('0.00005').mul(converted.length).mul(2);

      if (difference.abs().lessThanOrEqualTo(rounding)) {
        this.absorbRounding(converted, difference);
      } else {
        validated.lines.push({
          line_no: validated.lines.length + 1,
          account_id: await this.mappingsService.resolveAccountId(
            'fx_gain_loss',
            bookId,
            trx,
          ),
          branch_id: bookId,
          debit: difference.isNegative()
            ? difference.abs().toFixed(MAX_DECIMALS)
            : '0.0000',
          credit: difference.isPositive()
            ? difference.toFixed(MAX_DECIMALS)
            : '0.0000',
          description: 'Exchange rate difference',
          currency_code: null,
          original_debit: null,
          original_credit: null,
          fx_rate: null,
          fx_snapshot_id: null,
        });
      }
    }

    validated.total = sum('debit').toFixed(MAX_DECIMALS);

    return { has_fx: true, fx_is_stale: stale };
  }

  /*
   * debit > credit by `difference` (or the opposite): lower the largest
   * converted line on the larger side.
   */
  private absorbRounding(lines: ValidatedLine[], difference: Decimal): void {
    const side: 'debit' | 'credit' = difference.isPositive()
      ? 'debit'
      : 'credit';
    const candidates = lines.filter((line) =>
      new Decimal(line[side]).greaterThan(0),
    );
    const target = candidates.sort((a, b) =>
      new Decimal(b[side]).comparedTo(a[side]),
    )[0];

    if (target) {
      target[side] = new Decimal(target[side])
        .minus(difference.abs())
        .toFixed(MAX_DECIMALS);

      return;
    }

    /* no converted line on that side: raise one on the other side */
    const other: 'debit' | 'credit' = side === 'debit' ? 'credit' : 'debit';
    const fallback = lines
      .filter((line) => new Decimal(line[other]).greaterThan(0))
      .sort((a, b) => new Decimal(b[other]).comparedTo(a[other]))[0];

    if (fallback) {
      fallback[other] = new Decimal(fallback[other])
        .plus(difference.abs())
        .toFixed(MAX_DECIMALS);
    }
  }

  private async assertAccounts(
    trx: Knex.Transaction,
    lines: PostingLineInput[],
    skipStateChecks: boolean,
  ): Promise<string[]> {
    const ids = [...new Set(lines.map((line) => line.account_id))];
    const accounts = await this.journalEntriesRepository.findAccounts(trx, ids);
    const byId = new Map(accounts.map((account) => [account.id, account]));

    lines.forEach((line, index) => {
      const account = byId.get(line.account_id);

      if (!account) {
        throw new UnprocessableEntityException({
          code: 'ACCOUNT_NOT_FOUND',
          message: 'Account was not found.',
          line_index: index,
        });
      }

      /*
       * Reversals mirror an already-posted entry, so the account state
       * at that time is what matters.
       */
      if (!skipStateChecks && (!account.is_active || !account.is_postable)) {
        throw new UnprocessableEntityException({
          code: 'ACCOUNT_NOT_POSTABLE',
          message: 'Only active leaf accounts can be posted to.',
          line_index: index,
          account_code: account.code,
        });
      }
    });

    return lines.map(
      (line) => (byId.get(line.account_id) as PostingAccountRow).book_branch_id,
    );
  }

  private async assertBranches(
    trx: Knex.Transaction,
    lines: PostingLineInput[],
  ): Promise<void> {
    const ids = [
      ...new Set(
        lines
          .map((line) => line.branch_id)
          .filter((id): id is string => typeof id === 'string'),
      ),
    ];

    if (ids.length === 0) {
      return;
    }

    const found = new Set(
      (await this.journalEntriesRepository.findBranchIds(trx, ids)).map(
        (row) => row.id,
      ),
    );

    lines.forEach((line, index) => {
      if (line.branch_id && !found.has(line.branch_id)) {
        throw new UnprocessableEntityException({
          code: 'BRANCH_NOT_FOUND',
          message: 'Branch was not found.',
          line_index: index,
        });
      }
    });
  }
}
