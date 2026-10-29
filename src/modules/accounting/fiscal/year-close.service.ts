import { createHash } from 'node:crypto';

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';

import { BookAccessService } from '../books/book-access.service';
import { BooksService } from '../books/books.service';
import { JournalEntriesRepository } from '../journal-entries/journal-entries.repository';
import { PostingService } from '../journal-entries/posting.service';
import { MappingsService } from '../mappings/mappings.service';

import type {
  ListYearClosesQueryDto,
  OpeningBalancesQueryDto,
  RequestYearCloseDto,
} from './dto/fiscal-year.dto';

import { fiscalYearPeriods } from './fiscal-calendar';
import { FiscalRepository } from './fiscal.repository';
import { FiscalService } from './fiscal.service';
import type {
  FiscalYearCloseEventRow,
  FiscalYearCloseRow,
  FiscalYearSnapshot,
  FiscalYearSnapshotLine,
} from './fiscal.types';

const APP = 'app';
const REQUEST_PERMISSION = 'acc.period.update';
const APPROVE_PERMISSION = 'acc.period.approve';
const VIEW_PERMISSION = 'acc.period.view';

export interface ChecklistItem {
  code: string;
  /* blocking = the request / approval is refused while it fails */
  severity: 'blocking' | 'warning' | 'info';
  passed: boolean;
  message: string;
  details?: unknown;
}

export interface YearCloseChecklist {
  fiscal_year: number;
  book_branch_id: string;
  can_close: boolean;
  items: ChecklistItem[];
}

export interface YearCloseDetail extends FiscalYearCloseRow {
  events: FiscalYearCloseEventRow[];
}

export interface OpeningBalanceLine {
  account_id: string;
  code: string;
  name: string;
  debit_amount: string;
  credit_amount: string;
}

export interface OpeningBalancesView {
  fiscal_year: number;
  opening_for_fiscal_year: number;
  book_branch_id: string;
  as_of: string;
  /* false → the year was not closed yet, so the result is still open */
  year_closed: boolean;
  /* the approved snapshot taken at the close, when there is one */
  snapshot_hash: string | null;
  total_debit: string;
  total_credit: string;
  lines: OpeningBalanceLine[];
}

interface NetRow {
  account_id: string;
  branch_id: string | null;
  net: string;
}

interface BalanceRow {
  account_id: string;
  code: string;
  name: string;
  net: string;
}

interface YearRow {
  fiscal_year: number;
}

interface CountRow {
  count: string;
}

interface SideRow {
  key: string;
  net: string;
}

function money(value: Decimal): string {
  return value.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);
}

function dateOnly(value: unknown): string {
  return value instanceof Date
    ? value.toISOString().slice(0, 10)
    : String(value).slice(0, 10);
}

/*
 * FR-ACC-025 — the fiscal-year close of ONE book:
 *
 *   request  (acc.period.update)  — the checklist must pass
 *   approve  (acc.period.approve) — by another user unless
 *            acc_settings.allow_self_approval; the approval posts the
 *            `closing` entry (every revenue / cost / expense account to
 *            zero, the net result to retained earnings) dated the last
 *            day of the year, and stores the approved snapshot
 *   reopen   request (acc.period.update) → approval (acc.period.approve,
 *            another user) → the closing entry is reversed (same date)
 *            and the year accepts corrections until it is closed again.
 *
 * Every step is an event of the append-only audit trail. While a year
 * is `closed` (or waiting to be reopened) nothing can be posted into it
 * (FiscalService.assertDatePostable). The balance-sheet balances carry
 * over by themselves, so the opening balances of the next year stay
 * computed from the ledger (no second opening entry); the snapshot is
 * the approved evidence.
 */
@Injectable()
export class YearCloseService {
  constructor(
    private readonly fiscalRepository: FiscalRepository,
    private readonly fiscalService: FiscalService,
    private readonly postingService: PostingService,
    private readonly journalEntriesRepository: JournalEntriesRepository,
    private readonly mappingsService: MappingsService,
    private readonly booksService: BooksService,
    private readonly access: BookAccessService,
  ) {}

  /* ------------------------------ reads ----------------------------- */

  async list(
    query: ListYearClosesQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<FiscalYearCloseRow[]> {
    const rows = await this.fiscalRepository.listYearCloses({
      bookBranchId: query.book_branch_id,
      fiscalYear: query.fiscal_year,
      status: query.status,
    });
    const visible: FiscalYearCloseRow[] = [];

    for (const row of rows) {
      try {
        await this.access.assertRead(user, VIEW_PERMISSION, row.book_branch_id);
        visible.push({ ...row, snapshot: null });
      } catch {
        /* a book the user cannot read is left out */
      }
    }

    return visible;
  }

  async getDetail(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<YearCloseDetail> {
    const row = await this.fiscalRepository.findYearCloseById(id);

    if (!row) throw this.notFound();

    await this.access.assertRead(user, VIEW_PERMISSION, row.book_branch_id);

    return {
      ...row,
      events: await this.fiscalRepository.listYearCloseEvents(id),
    };
  }

  async checklist(
    year: number,
    bookBranchId: string,
    user: AuthenticatedUserContext,
  ): Promise<YearCloseChecklist> {
    this.assertYear(year);
    await this.access.assertRead(user, VIEW_PERMISSION, bookBranchId);

    return this.fiscalRepository.transaction(async (trx) => {
      await this.booksService.getBook(bookBranchId, trx);

      return this.buildChecklist(trx, year, bookBranchId);
    });
  }

  /* ----------------------------- request ---------------------------- */

  async requestClose(
    year: number,
    dto: RequestYearCloseDto,
    user: AuthenticatedUserContext,
  ): Promise<YearCloseDetail> {
    this.assertYear(year);
    await this.assertWrite(user, REQUEST_PERMISSION, dto.book_branch_id);

    const actorUserId = user.claims.sub;

    const id = await this.fiscalRepository.transaction(async (trx) => {
      await this.booksService.getBook(dto.book_branch_id, trx);
      await this.lockYear(trx, dto.book_branch_id, year);

      const existing = await this.fiscalRepository.lockYearCloseByBookYear(
        trx,
        dto.book_branch_id,
        year,
      );

      if (existing) {
        if (existing.status === 'closed') {
          throw new ConflictException({
            code: 'FISCAL_YEAR_ALREADY_CLOSED',
            message: 'This fiscal year is already closed for this book.',
            year_close_id: existing.id,
          });
        }

        if (
          existing.status === 'requested' ||
          existing.status === 'reopen_requested'
        ) {
          throw new ConflictException({
            code: 'CLOSE_REQUEST_EXISTS',
            message: 'A request for this fiscal year is already waiting.',
            year_close_id: existing.id,
            status: existing.status,
          });
        }
      }

      const checklist = await this.buildChecklist(
        trx,
        year,
        dto.book_branch_id,
      );

      this.assertChecklist(checklist);

      const base = {
        status: 'requested',
        requested_by: actorUserId,
        requested_at: trx.fn.now(),
        request_note: dto.note?.trim() || null,
        approved_by: null,
        approved_at: null,
        rejected_by: null,
        rejected_at: null,
        reject_reason: null,
      };
      const row = existing
        ? await this.fiscalRepository.updateYearClose(trx, existing.id, {
            ...base,
            /* a reopened year closed again counts as the next close */
            generation:
              existing.status === 'reopened'
                ? existing.generation + 1
                : existing.generation,
          })
        : await this.fiscalRepository.insertYearClose(trx, {
            ...base,
            book_branch_id: dto.book_branch_id,
            fiscal_year: year,
          });

      await this.fiscalRepository.insertYearCloseEvent(trx, {
        close_id: row.id,
        event_type: 'close_requested',
        actor_id: actorUserId,
        note: dto.note?.trim() || null,
        payload: {
          warnings: checklist.items
            .filter((item) => !item.passed && item.severity !== 'blocking')
            .map((item) => item.code),
        },
      });

      return row.id;
    });

    return this.getDetail(id, user);
  }

  async cancelRequest(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<YearCloseDetail> {
    const actorUserId = user.claims.sub;

    await this.fiscalRepository.transaction(async (trx) => {
      const row = await this.lockRow(trx, id);

      this.assertStatus(row, ['requested']);
      await this.assertWrite(user, REQUEST_PERMISSION, row.book_branch_id);

      await this.fiscalRepository.updateYearClose(trx, id, {
        status: 'cancelled',
      });
      await this.fiscalRepository.insertYearCloseEvent(trx, {
        close_id: id,
        event_type: 'close_cancelled',
        actor_id: actorUserId,
      });
    });

    return this.getDetail(id, user);
  }

  async rejectRequest(
    id: string,
    reason: string,
    user: AuthenticatedUserContext,
  ): Promise<YearCloseDetail> {
    const actorUserId = user.claims.sub;

    await this.fiscalRepository.transaction(async (trx) => {
      const row = await this.lockRow(trx, id);

      this.assertStatus(row, ['requested']);
      await this.assertWrite(user, APPROVE_PERMISSION, row.book_branch_id);

      await this.fiscalRepository.updateYearClose(trx, id, {
        status: 'rejected',
        rejected_by: actorUserId,
        rejected_at: trx.fn.now(),
        reject_reason: reason.trim(),
      });
      await this.fiscalRepository.insertYearCloseEvent(trx, {
        close_id: id,
        event_type: 'close_rejected',
        actor_id: actorUserId,
        note: reason.trim(),
      });
    });

    return this.getDetail(id, user);
  }

  /* ----------------------------- approve ---------------------------- */

  /*
   * The approval executes the close in the same transaction: either the
   * closing entry, the snapshot and the status change all happen, or
   * nothing does.
   */
  async approveClose(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<YearCloseDetail> {
    const actorUserId = user.claims.sub;

    await this.fiscalRepository.transaction(async (trx) => {
      const head = await this.fiscalRepository.findYearCloseById(id, trx);

      if (!head) throw this.notFound();

      /* one close at a time per book and year */
      await this.lockYear(trx, head.book_branch_id, head.fiscal_year);

      const row = await this.lockRow(trx, id);

      this.assertStatus(row, ['requested']);
      await this.assertWrite(user, APPROVE_PERMISSION, row.book_branch_id);
      await this.assertNotSelf(trx, row.requested_by, actorUserId);

      const year = row.fiscal_year;
      const bookId = row.book_branch_id;
      const checklist = await this.buildChecklist(trx, year, bookId);

      this.assertChecklist(checklist);

      const settings = await this.fiscalRepository.getSettings(trx);
      const ranges = fiscalYearPeriods(
        year,
        settings.fiscal_year_start_month as number,
      );
      const start = ranges[0].start_date;
      const end = ranges[11].end_date;

      await this.fiscalRepository.insertPeriods(trx, ranges);

      const rows = await this.resultBalances(trx, bookId, start, end);
      let closingEntryId: string | null = null;
      let net = new Decimal(0);

      /*
       * A year without any revenue / expense balance (no activity, or
       * everything netted to zero) is closed without a closing entry.
       */
      if (rows.length > 0) {
        const retained = await this.mappingsService.resolveAccountId(
          'retained_earnings',
          bookId,
          trx,
        );
        const lines: {
          account_id: string;
          branch_id: string | null;
          debit?: string;
          credit?: string;
          description: string;
        }[] = [];
        const perBranch = new Map<string | null, Decimal>();

        for (const line of rows) {
          const value = new Decimal(line.net);

          lines.push({
            account_id: line.account_id,
            branch_id: line.branch_id,
            ...(value.greaterThan(0)
              ? { credit: money(value) }
              : { debit: money(value.abs()) }),
            description: `Close ${year}`,
          });
          perBranch.set(
            line.branch_id,
            (perBranch.get(line.branch_id) ?? new Decimal(0)).plus(value),
          );
          net = net.plus(value);
        }

        for (const [branchId, value] of perBranch) {
          if (value.isZero()) continue;

          lines.push({
            account_id: retained,
            branch_id: branchId,
            ...(value.greaterThan(0)
              ? { debit: money(value) }
              : { credit: money(value.abs()) }),
            description: `Result of ${year} to retained earnings`,
          });
        }

        const entry = await this.postingService.postEntry(
          trx,
          {
            entry_date: end,
            entry_type: 'closing',
            description: `Fiscal year ${year} close`,
            lines,
          },
          actorUserId,
          {
            skipAccountChecks: true,
            officialClose: { closeId: id, action: 'close' },
          },
        );

        closingEntryId = entry.id;
      }

      const netResult = net.negated();
      const snapshot = await this.buildSnapshot(
        trx,
        year,
        bookId,
        end,
        rows,
        netResult,
      );

      await this.fiscalRepository.updateYearClose(trx, id, {
        status: 'closed',
        approved_by: actorUserId,
        approved_at: trx.fn.now(),
        closing_entry_id: closingEntryId,
        net_result: money(netResult),
        accounts_closed: new Set(rows.map((line) => line.account_id)).size,
        snapshot: JSON.stringify(snapshot),
        snapshot_hash: this.hashOf(snapshot),
      });
      await this.fiscalRepository.insertYearCloseEvent(trx, {
        close_id: id,
        event_type: 'close_approved',
        actor_id: actorUserId,
        payload: { self_approved: row.requested_by === actorUserId },
      });
      await this.fiscalRepository.insertYearCloseEvent(trx, {
        close_id: id,
        event_type: 'year_closed',
        actor_id: actorUserId,
        payload: {
          closing_entry_id: closingEntryId,
          net_result: money(netResult),
          snapshot_hash: this.hashOf(snapshot),
          warnings: checklist.items
            .filter((item) => !item.passed && item.severity !== 'blocking')
            .map((item) => item.code),
        },
      });
    });

    return this.getDetail(id, user);
  }

  /* ------------------------------ reopen ---------------------------- */

  async requestReopen(
    id: string,
    reason: string,
    user: AuthenticatedUserContext,
  ): Promise<YearCloseDetail> {
    const actorUserId = user.claims.sub;

    await this.fiscalRepository.transaction(async (trx) => {
      const head = await this.fiscalRepository.findYearCloseById(id, trx);

      if (!head) throw this.notFound();

      await this.lockYear(trx, head.book_branch_id, head.fiscal_year);

      const row = await this.lockRow(trx, id);

      this.assertStatus(row, ['closed']);
      await this.assertWrite(user, REQUEST_PERMISSION, row.book_branch_id);

      /* years are reopened newest first */
      const later = await trx<FiscalYearCloseRow>('acc_fiscal_year_closes')
        .withSchema(APP)
        .where({ book_branch_id: row.book_branch_id })
        .where('fiscal_year', '>', row.fiscal_year)
        .whereIn('status', ['closed', 'reopen_requested'])
        .first();

      if (later) {
        throw new ConflictException({
          code: 'LATER_YEAR_CLOSED',
          message: `Reopen fiscal year ${later.fiscal_year} first.`,
          fiscal_year: later.fiscal_year,
        });
      }

      await this.fiscalRepository.updateYearClose(trx, id, {
        status: 'reopen_requested',
        reopen_requested_by: actorUserId,
        reopen_requested_at: trx.fn.now(),
        reopen_reason: reason.trim(),
        reopen_approved_by: null,
        reopen_approved_at: null,
      });
      await this.fiscalRepository.insertYearCloseEvent(trx, {
        close_id: id,
        event_type: 'reopen_requested',
        actor_id: actorUserId,
        note: reason.trim(),
      });
    });

    return this.getDetail(id, user);
  }

  /* back to `closed` — the year stays frozen */
  async rejectReopen(
    id: string,
    reason: string,
    user: AuthenticatedUserContext,
  ): Promise<YearCloseDetail> {
    const actorUserId = user.claims.sub;

    await this.fiscalRepository.transaction(async (trx) => {
      const row = await this.lockRow(trx, id);

      this.assertStatus(row, ['reopen_requested']);
      await this.assertWrite(user, APPROVE_PERMISSION, row.book_branch_id);

      await this.fiscalRepository.updateYearClose(trx, id, {
        status: 'closed',
      });
      await this.fiscalRepository.insertYearCloseEvent(trx, {
        close_id: id,
        event_type: 'reopen_rejected',
        actor_id: actorUserId,
        note: reason.trim(),
      });
    });

    return this.getDetail(id, user);
  }

  /*
   * Approving the reopen reverses the closing entry (dated like the
   * closing entry, so the result of the year goes back into the YEAR
   * and never into the next one) and opens the year to corrections.
   */
  async approveReopen(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<YearCloseDetail> {
    const actorUserId = user.claims.sub;

    await this.fiscalRepository.transaction(async (trx) => {
      const head = await this.fiscalRepository.findYearCloseById(id, trx);

      if (!head) throw this.notFound();

      await this.lockYear(trx, head.book_branch_id, head.fiscal_year);

      const row = await this.lockRow(trx, id);

      this.assertStatus(row, ['reopen_requested']);
      await this.assertWrite(user, APPROVE_PERMISSION, row.book_branch_id);
      await this.assertNotSelf(trx, row.reopen_requested_by, actorUserId);

      let reversalId: string | null = null;

      if (row.closing_entry_id) {
        reversalId = await this.reverseClosingEntry(trx, row, actorUserId);
      }

      await this.fiscalRepository.updateYearClose(trx, id, {
        status: 'reopened',
        reopen_approved_by: actorUserId,
        reopen_approved_at: trx.fn.now(),
        reopen_reversal_entry_id: reversalId,
      });
      await this.fiscalRepository.insertYearCloseEvent(trx, {
        close_id: id,
        event_type: 'reopen_approved',
        actor_id: actorUserId,
        payload: { self_approved: row.reopen_requested_by === actorUserId },
      });
      await this.fiscalRepository.insertYearCloseEvent(trx, {
        close_id: id,
        event_type: 'year_reopened',
        actor_id: actorUserId,
        note: row.reopen_reason,
        payload: { reversal_entry_id: reversalId },
      });
    });

    return this.getDetail(id, user);
  }

  /*
   * GET /accounting/opening-balances — the balance-sheet balances at
   * the end of the year (they are the opening balances of the next).
   */
  async openingBalances(
    query: OpeningBalancesQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<OpeningBalancesView> {
    await this.access.assertRead(user, VIEW_PERMISSION, query.book_branch_id);

    const settings = await this.fiscalRepository.getSettings();

    if (settings.fiscal_year_start_month === null) {
      throw new UnprocessableEntityException({
        code: 'FISCAL_YEAR_NOT_CONFIGURED',
        message: 'Set the fiscal year start month first.',
      });
    }

    const ranges = fiscalYearPeriods(
      query.fiscal_year,
      settings.fiscal_year_start_month,
    );
    const end = ranges[11].end_date;
    const knex = this.fiscalRepository.connection();

    const closed = await knex<FiscalYearCloseRow>('acc_fiscal_year_closes')
      .withSchema(APP)
      .where({
        book_branch_id: query.book_branch_id,
        fiscal_year: query.fiscal_year,
        status: 'closed',
      })
      .first();

    const lines = await this.balanceSheetBalances(
      knex,
      query.book_branch_id,
      end,
    );

    let totalDebit = new Decimal(0);
    let totalCredit = new Decimal(0);

    const view = lines.map((row) => {
      const value = new Decimal(row.net);

      if (value.greaterThan(0)) totalDebit = totalDebit.plus(value);
      else totalCredit = totalCredit.plus(value.abs());

      return {
        account_id: row.account_id,
        code: row.code,
        name: row.name,
        debit_amount: money(value.greaterThan(0) ? value : new Decimal(0)),
        credit_amount: money(value.lessThan(0) ? value.abs() : new Decimal(0)),
      };
    });

    return {
      fiscal_year: query.fiscal_year,
      opening_for_fiscal_year: query.fiscal_year + 1,
      book_branch_id: query.book_branch_id,
      as_of: end,
      year_closed: closed !== undefined,
      snapshot_hash: closed?.snapshot_hash ?? null,
      total_debit: money(totalDebit),
      total_credit: money(totalCredit),
      lines: view,
    };
  }

  /* ----------------------------- checklist -------------------------- */

  private async buildChecklist(
    trx: Knex.Transaction,
    year: number,
    bookId: string,
  ): Promise<YearCloseChecklist> {
    const settings = await this.fiscalRepository.getSettings(trx);

    if (settings.fiscal_year_start_month === null) {
      throw new UnprocessableEntityException({
        code: 'FISCAL_YEAR_NOT_CONFIGURED',
        message: 'Set the fiscal year start month first.',
      });
    }

    const ranges = fiscalYearPeriods(year, settings.fiscal_year_start_month);
    const start = ranges[0].start_date;
    const end = ranges[11].end_date;
    const today = await this.fiscalService.today(trx);
    const items: ChecklistItem[] = [];

    items.push({
      code: 'YEAR_ENDED',
      severity: 'blocking',
      passed: today > end,
      message: 'A fiscal year can be closed only after its last day.',
      details: { end_date: end },
    });

    /* every earlier year with postings must be closed first */
    const earlier = await trx.raw<{ rows: YearRow[] }>(
      `SELECT DISTINCT p.fiscal_year
         FROM ${APP}.acc_journal_entries e
         JOIN ${APP}.acc_periods p
           ON e.entry_date BETWEEN p.start_date AND p.end_date
        WHERE e.book_branch_id = ?
          AND e.status IN ('posted', 'reversed')
          AND p.fiscal_year < ?
        ORDER BY p.fiscal_year`,
      [bookId, year],
    );
    const closedYears = new Set(
      (
        await trx<FiscalYearCloseRow>('acc_fiscal_year_closes')
          .withSchema(APP)
          .where({ book_branch_id: bookId, status: 'closed' })
          .select('fiscal_year')
      ).map((row) => Number(row.fiscal_year)),
    );
    const notClosed = earlier.rows
      .map((row) => Number(row.fiscal_year))
      .filter((fiscalYear) => !closedYears.has(fiscalYear));

    items.push({
      code: 'PRIOR_YEARS_CLOSED',
      severity: 'blocking',
      passed: notClosed.length === 0,
      message:
        'Earlier fiscal years that have postings in this book must be closed first.',
      details: { not_closed_years: notClosed },
    });

    const pending = await this.fiscalRepository.findPendingEntries(
      trx,
      start,
      end,
      bookId,
    );

    items.push({
      code: 'PENDING_ENTRIES',
      severity: 'blocking',
      passed: pending.length === 0,
      message: 'Post, reject or delete the draft and pending entries first.',
      details: { entries: pending },
    });

    /* unfinished stock, purchasing and payroll documents */
    const open = await this.openDocuments(trx, bookId, start, end);

    items.push({
      code: 'OPEN_DOCUMENTS',
      severity: 'blocking',
      passed: Object.values(open).every((count) => count === 0),
      message:
        'Finish or cancel the stock counts, stock vouchers, transfers, goods receipts, purchase invoices, supplier returns and payroll runs that are still open.',
      details: open,
    });

    const openPeriods = await trx('acc_periods')
      .withSchema(APP)
      .where({ fiscal_year: year, status: 'open' })
      .count<CountRow[]>('* as count');

    items.push({
      code: 'PERIODS_STILL_OPEN',
      severity: 'warning',
      passed: Number(openPeriods[0]?.count ?? 0) === 0,
      message:
        'Some periods of the year are not closed. The year close does not need them closed.',
      details: { open_periods: Number(openPeriods[0]?.count ?? 0) },
    });

    const mother = await this.booksService.motherBranchIdOrNull();

    if (mother === bookId) {
      const mismatches = await this.currentAccountMismatches(trx, mother, end);

      items.push({
        code: 'CURRENT_ACCOUNTS_MATCHED',
        severity: 'warning',
        passed: mismatches.length === 0,
        message:
          'The head-office current accounts (1108) must equal the branch current accounts (2105) at the year end.',
        details: { branches: mismatches },
      });
    }

    items.push({
      code: 'ACCRUALS_AND_ADJUSTMENTS',
      severity: 'info',
      passed: true,
      message:
        'Accrued expenses, depreciation and other adjustments are manual entries: confirm they are posted before approving.',
    });

    return {
      fiscal_year: year,
      book_branch_id: bookId,
      can_close: items.every(
        (item) => item.severity !== 'blocking' || item.passed,
      ),
      items,
    };
  }

  private assertChecklist(checklist: YearCloseChecklist): void {
    if (checklist.can_close) return;

    throw new UnprocessableEntityException({
      code: 'YEAR_CLOSE_CHECKLIST_FAILED',
      message: 'The pre-close checklist has failed items.',
      items: checklist.items.filter(
        (item) => item.severity === 'blocking' && !item.passed,
      ),
    });
  }

  /*
   * Documents of the book's branch that exist at the year end and are
   * still unfinished.
   */
  private async openDocuments(
    trx: Knex.Transaction,
    bookId: string,
    start: string,
    end: string,
  ): Promise<Record<string, number>> {
    const count = async (
      sql: string,
      params: Knex.Value[],
    ): Promise<number> => {
      const result = await trx.raw<{ rows: CountRow[] }>(sql, params);

      return Number(result.rows[0]?.count ?? 0);
    };
    const cutoff = `${end} 23:59:59.999`;
    const mother = await this.booksService.motherBranchIdOrNull();
    const result: Record<string, number> = {
      stock_counts: await count(
        `SELECT COUNT(*) AS count FROM ${APP}.inv_stock_counts
          WHERE branch_id = ? AND status IN ('open', 'pending_approval')
            AND created_at <= ?::timestamp`,
        [bookId, cutoff],
      ),
      stock_vouchers: await count(
        `SELECT COUNT(*) AS count FROM ${APP}.inv_vouchers
          WHERE branch_id = ? AND status IN ('draft', 'pending_approval')
            AND created_at <= ?::timestamp`,
        [bookId, cutoff],
      ),
      transfers: await count(
        `SELECT COUNT(*) AS count FROM ${APP}.trf_transfers
          WHERE (source_branch_id = ? OR destination_branch_id = ?)
            AND status IN ('draft', 'pending_approval', 'approved', 'in_transit')
            AND created_at <= ?::timestamp`,
        [bookId, bookId, cutoff],
      ),
      goods_receipts: await count(
        `SELECT COUNT(*) AS count FROM ${APP}.pur_goods_receipts
          WHERE branch_id = ? AND status = 'draft' AND receipt_date <= ?`,
        [bookId, end],
      ),
      purchase_invoices: await count(
        `SELECT COUNT(*) AS count FROM ${APP}.pur_invoices
          WHERE branch_id = ?
            AND status IN ('draft', 'blocked', 'pending_approval')
            AND invoice_date <= ?`,
        [bookId, end],
      ),
      supplier_returns: await count(
        `SELECT COUNT(*) AS count FROM ${APP}.pur_returns
          WHERE branch_id = ? AND status = 'draft' AND return_date <= ?`,
        [bookId, end],
      ),
    };

    if (mother === bookId) {
      result.payroll_runs = await count(
        `SELECT COUNT(*) AS count FROM ${APP}.hr_payroll_runs
          WHERE status IN ('draft', 'pending_approval')
            AND period_month BETWEEN ? AND ?`,
        [start, end],
      );
    }

    return result;
  }

  /*
   * 1108-<branch> in the mother book against 2105 of that branch book,
   * both at the year end. A difference is a warning (the settlement
   * policy is an accounting decision).
   */
  private async currentAccountMismatches(
    trx: Knex.Transaction,
    motherId: string,
    end: string,
  ): Promise<
    { branch_id: string; mother_side: string; branch_side: string }[]
  > {
    const mine = await trx.raw<{ rows: SideRow[] }>(
      `SELECT a.counterpart_branch_id::text AS key,
              SUM(l.debit - l.credit)::text AS net
         FROM ${APP}.acc_journal_lines l
         JOIN ${APP}.acc_journal_entries e ON e.id = l.entry_id
         JOIN ${APP}.acc_accounts a ON a.id = l.account_id
        WHERE e.status IN ('posted', 'reversed')
          AND e.book_branch_id = ?
          AND e.entry_date <= ?
          AND a.counterpart_branch_id IS NOT NULL
        GROUP BY a.counterpart_branch_id`,
      [motherId, end],
    );
    const theirs = await trx.raw<{ rows: SideRow[] }>(
      `SELECT e.book_branch_id::text AS key,
              SUM(l.credit - l.debit)::text AS net
         FROM ${APP}.acc_journal_lines l
         JOIN ${APP}.acc_journal_entries e ON e.id = l.entry_id
         JOIN ${APP}.acc_accounts a ON a.id = l.account_id
        WHERE e.status IN ('posted', 'reversed')
          AND e.book_branch_id <> ?
          AND e.entry_date <= ?
          AND a.system_key = 'head_office_current'
        GROUP BY e.book_branch_id`,
      [motherId, end],
    );
    const motherSide = new Map(mine.rows.map((row) => [row.key, row.net]));
    const branchSide = new Map(theirs.rows.map((row) => [row.key, row.net]));
    const result: {
      branch_id: string;
      mother_side: string;
      branch_side: string;
    }[] = [];

    for (const key of new Set([...motherSide.keys(), ...branchSide.keys()])) {
      const left = new Decimal(motherSide.get(key) ?? 0);
      const right = new Decimal(branchSide.get(key) ?? 0);

      if (!left.eq(right)) {
        result.push({
          branch_id: key,
          mother_side: money(left),
          branch_side: money(right),
        });
      }
    }

    return result;
  }

  /* ----------------------------- helpers ---------------------------- */

  private async reverseClosingEntry(
    trx: Knex.Transaction,
    row: FiscalYearCloseRow,
    actorUserId: string,
  ): Promise<string> {
    const entryId = row.closing_entry_id as string;
    const entry = await trx('acc_journal_entries')
      .withSchema(APP)
      .where({ id: entryId })
      .forUpdate()
      .first<
        | {
            id: string;
            entry_date: string;
            entry_number: string;
            status: string;
            has_fx: boolean;
            fx_is_stale: boolean;
          }
        | undefined
      >();

    if (!entry || entry.status !== 'posted') {
      throw new ConflictException({
        code: 'CLOSING_ENTRY_NOT_POSTED',
        message: 'The closing entry of this year is not a live posted entry.',
        entry_id: entryId,
      });
    }

    const lines = await this.journalEntriesRepository.findLines(entryId, trx);
    const reason = `Reopen of fiscal year ${row.fiscal_year}`;
    const created = await this.postingService.postEntry(
      trx,
      {
        entry_date: dateOnly(entry.entry_date),
        entry_type: 'reversal',
        description: `Reversal of ${entry.entry_number}: ${reason}`,
        reverses_entry_id: entry.id,
        precomputed_fx: {
          has_fx: entry.has_fx,
          fx_is_stale: entry.fx_is_stale,
        },
        lines: lines.map((line) => ({
          account_id: line.account_id,
          branch_id: line.branch_id,
          debit: line.credit,
          credit: line.debit,
          description: line.description,
          currency_code: line.currency_code,
          original_debit: line.original_credit,
          original_credit: line.original_debit,
          fx_rate: line.fx_rate,
          fx_snapshot_id: line.fx_snapshot_id,
        })),
      },
      actorUserId,
      {
        skipAccountChecks: true,
        officialClose: { closeId: row.id, action: 'reopen' },
      },
    );

    await this.journalEntriesRepository.updateEntry(trx, entry.id, {
      status: 'reversed',
      reversed_by_entry_id: created.id,
      reversed_at: trx.fn.now(),
      reversed_by: actorUserId,
      reversal_reason: reason,
      updated_at: trx.fn.now(),
      updated_by: actorUserId,
    });

    return created.id;
  }

  /*
   * Income-statement balances before the closing entry, and the
   * balance-sheet balances at the year end (after it).
   */
  private async buildSnapshot(
    trx: Knex.Transaction,
    year: number,
    bookId: string,
    end: string,
    resultRows: NetRow[],
    netResult: Decimal,
  ): Promise<FiscalYearSnapshot> {
    const codes = new Map<string, string>();
    const plNet = new Map<string, Decimal>();

    for (const row of resultRows) {
      plNet.set(
        row.account_id,
        (plNet.get(row.account_id) ?? new Decimal(0)).plus(row.net),
      );
    }

    if (plNet.size > 0) {
      const found = await trx('acc_accounts')
        .withSchema(APP)
        .whereIn('id', [...plNet.keys()])
        .select<{ id: string; code: string }[]>('id', 'code');

      for (const account of found) codes.set(account.id, account.code);
    }

    const lines: FiscalYearSnapshotLine[] = [];

    for (const [accountId, value] of plNet) {
      lines.push({
        account_id: accountId,
        code: codes.get(accountId) ?? '',
        statement: 'income_statement',
        debit: money(value.greaterThan(0) ? value : new Decimal(0)),
        credit: money(value.lessThan(0) ? value.abs() : new Decimal(0)),
      });
    }

    let totalDebit = new Decimal(0);
    let totalCredit = new Decimal(0);

    for (const row of await this.balanceSheetBalances(trx, bookId, end)) {
      const value = new Decimal(row.net);

      if (value.greaterThan(0)) totalDebit = totalDebit.plus(value);
      else totalCredit = totalCredit.plus(value.abs());

      lines.push({
        account_id: row.account_id,
        code: row.code,
        statement: 'balance_sheet',
        debit: money(value.greaterThan(0) ? value : new Decimal(0)),
        credit: money(value.lessThan(0) ? value.abs() : new Decimal(0)),
      });
    }

    lines.sort((a, b) =>
      a.statement === b.statement
        ? a.code.localeCompare(b.code)
        : a.statement.localeCompare(b.statement),
    );

    return {
      fiscal_year: year,
      book_branch_id: bookId,
      as_of: end,
      net_result: money(netResult),
      balance_sheet_total_debit: money(totalDebit),
      balance_sheet_total_credit: money(totalCredit),
      lines,
    };
  }

  private hashOf(snapshot: FiscalYearSnapshot): string {
    return createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
  }

  private async balanceSheetBalances(
    db: Knex | Knex.Transaction,
    bookId: string,
    end: string,
  ): Promise<BalanceRow[]> {
    const result = await db.raw<{ rows: BalanceRow[] }>(
      `SELECT a.id AS account_id, a.code, a.name,
              SUM(l.debit - l.credit)::text AS net
         FROM ${APP}.acc_journal_lines l
         JOIN ${APP}.acc_journal_entries e ON e.id = l.entry_id
         JOIN ${APP}.acc_accounts a ON a.id = l.account_id
        WHERE e.status IN ('posted', 'reversed')
          AND e.book_branch_id = ?
          AND e.entry_date <= ?
          AND a.statement = 'balance_sheet'
        GROUP BY a.id, a.code, a.name
       HAVING SUM(l.debit - l.credit) <> 0
        ORDER BY a.code`,
      [bookId, end],
    );

    return result.rows;
  }

  /*
   * Net (debit − credit) of every revenue / cost / expense account of
   * the book in the year, per line branch. A previous closing entry
   * (and its reversal) is left out, so a reopened year can be closed
   * again with the corrections in it.
   */
  private async resultBalances(
    trx: Knex.Transaction,
    bookBranchId: string,
    start: string,
    end: string,
  ): Promise<NetRow[]> {
    const result = await trx.raw<{ rows: NetRow[] }>(
      `SELECT l.account_id, l.branch_id,
              SUM(l.debit - l.credit)::text AS net
         FROM ${APP}.acc_journal_lines l
         JOIN ${APP}.acc_journal_entries e ON e.id = l.entry_id
         JOIN ${APP}.acc_accounts a ON a.id = l.account_id
        WHERE e.status IN ('posted', 'reversed')
          AND e.book_branch_id = ?
          AND e.entry_date BETWEEN ? AND ?
          AND a.statement = 'income_statement'
          AND e.entry_type <> 'closing'
          AND NOT (
            e.entry_type = 'reversal'
            AND e.reverses_entry_id IN (
              SELECT id FROM ${APP}.acc_journal_entries
               WHERE entry_type = 'closing'
            )
          )
        GROUP BY l.account_id, l.branch_id
       HAVING SUM(l.debit - l.credit) <> 0`,
      [bookBranchId, start, end],
    );

    return result.rows;
  }

  private async lockYear(
    trx: Knex.Transaction,
    bookId: string,
    year: number,
  ): Promise<void> {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [
      `year_close:${bookId}:${year}`,
    ]);
  }

  private async lockRow(
    trx: Knex.Transaction,
    id: string,
  ): Promise<FiscalYearCloseRow> {
    const row = await this.fiscalRepository.lockYearCloseById(trx, id);

    if (!row) throw this.notFound();

    return row;
  }

  private assertStatus(
    row: FiscalYearCloseRow,
    allowed: FiscalYearCloseRow['status'][],
  ): void {
    if (!allowed.includes(row.status)) {
      throw new ConflictException({
        code: 'YEAR_CLOSE_INVALID_STATE',
        message: `This action needs the status ${allowed.join(' / ')}, not ${row.status}.`,
        status: row.status,
      });
    }
  }

  /*
   * The user who asked does not approve their own request, unless the
   * owner allowed self approval in the accounting settings.
   */
  private async assertNotSelf(
    trx: Knex.Transaction,
    requestedBy: string | null,
    actorUserId: string,
  ): Promise<void> {
    if (requestedBy !== actorUserId) return;

    const settings = await this.fiscalRepository.getSettings(trx);

    if (!settings.allow_self_approval) {
      throw new ForbiddenException({
        code: 'SELF_APPROVAL_NOT_ALLOWED',
        message: 'A request must be approved by another user.',
      });
    }
  }

  private async assertWrite(
    user: AuthenticatedUserContext,
    permission: string,
    bookId: string,
  ): Promise<void> {
    this.access.assertWrite(
      user,
      permission,
      bookId,
      await this.booksService.motherBranchIdOrNull(),
    );
  }

  private assertYear(year: number): void {
    if (!Number.isInteger(year) || year < 2000 || year > 2200) {
      throw new BadRequestException({
        code: 'INVALID_FISCAL_YEAR',
        message: 'The fiscal year must be between 2000 and 2200.',
      });
    }
  }

  private notFound(): NotFoundException {
    return new NotFoundException({
      code: 'YEAR_CLOSE_NOT_FOUND',
      message: 'The year close request was not found.',
    });
  }
}
