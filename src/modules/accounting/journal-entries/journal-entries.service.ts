import { randomUUID } from 'node:crypto';

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { ActivationGuardService } from '../../glue/activation-guard.service';
import { NotificationsService } from '../../notifications/notifications.service';

import { BookAccessService } from '../books/book-access.service';
import { BooksService } from '../books/books.service';
import { PostingDimensionsHook } from '../cost-centers/posting-dimensions.hook';
import { FiscalService } from '../fiscal/fiscal.service';
import { isValidDate } from '../fiscal/fiscal-calendar';
import type { AccPeriod } from '../fiscal/fiscal.types';

import type { CreateJournalEntryDto } from './dto/create-journal-entry.dto';
import type { ListJournalEntriesQueryDto } from './dto/list-journal-entries-query.dto';
import type { RejectJournalEntryDto } from './dto/reject-journal-entry.dto';
import type { ReverseJournalEntryDto } from './dto/reverse-journal-entry.dto';
import type { UpdateJournalEntryDto } from './dto/update-journal-entry.dto';

import { JournalEntriesRepository } from './journal-entries.repository';
import { PostingService } from './posting.service';

import type {
  EntryNumberRow,
  JournalEntry,
  JournalEntryDetail,
  JournalEntryStatus,
  PaginatedJournalEntries,
  PostingLineInput,
  ValidatedLines,
} from './journal-entries.types';

const VIEW = 'acc.journal-entry.view';
const CREATE = 'acc.journal-entry.create';
const APPROVE = 'acc.journal-entry.approve';
const VOID = 'acc.journal-entry.void';

/*
 * FR-ACC-007 — manual journal entries:
 * draft → pending_approval → posted (reject returns to draft).
 * FR-ACC-009 — reversal of posted entries.
 */
@Injectable()
export class JournalEntriesService {
  constructor(
    private readonly journalEntriesRepository: JournalEntriesRepository,
    private readonly postingService: PostingService,
    private readonly fiscalService: FiscalService,
    private readonly notifications: NotificationsService,
    private readonly booksService: BooksService,
    private readonly access: BookAccessService,
    private readonly activationGuard: ActivationGuardService,
    private readonly dimensionsHook: PostingDimensionsHook,
  ) {}

  async listEntries(
    query: ListJournalEntriesQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<PaginatedJournalEntries> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    if (query.book_branch_id) {
      await this.access.assertRead(user, VIEW, query.book_branch_id);
    }

    const visible = (await this.booksService.listAll())
      .filter((book) =>
        this.access.canRead(user, VIEW, book.branch_id, book.is_mother),
      )
      .map((book) => book.branch_id);

    const filters = {
      book_branch_ids: visible,
      book_branch_id: query.book_branch_id,
      status: query.status,
      entry_type: query.entry_type,
      account_id: query.account_id,
      branch_id: query.branch_id,
      has_fx: query.has_fx === undefined ? undefined : query.has_fx === 'true',
      fx_stale:
        query.fx_stale === undefined ? undefined : query.fx_stale === 'true',
      from: query.from,
      to: query.to,
      search: query.search?.trim() || undefined,
      limit,
      offset: (page - 1) * limit,
    };

    const [items, total, currency] = await Promise.all([
      this.journalEntriesRepository.findMany(filters),
      this.journalEntriesRepository.count(filters),
      this.journalEntriesRepository.baseCurrency(),
    ]);

    return {
      items: items.map((item) => ({ ...item, currency_code: currency })),
      total,
      page,
      limit,
    };
  }

  async getEntry(
    id: string,
    user?: AuthenticatedUserContext,
  ): Promise<JournalEntryDetail> {
    const entry = await this.journalEntriesRepository.findById(id);

    if (!entry) {
      throw this.entryNotFound();
    }

    if (user) await this.access.assertRead(user, VIEW, entry.book_branch_id);

    const linkedIds = [
      entry.reverses_entry_id,
      entry.reversed_by_entry_id,
    ].filter((value): value is string => value !== null);

    const [lines, linked, group] = await Promise.all([
      this.journalEntriesRepository.findLines(id),
      linkedIds.length > 0
        ? this.journalEntriesRepository.findEntryNumbers(linkedIds)
        : Promise.resolve<EntryNumberRow[]>([]),
      entry.posting_group_id
        ? this.journalEntriesRepository.findGroup(entry.posting_group_id)
        : Promise.resolve<JournalEntry[]>([]),
    ]);
    const names = await this.journalEntriesRepository.branchNames([
      entry.book_branch_id,
      ...group.map((item) => item.book_branch_id),
    ]);

    const numberOf = (linkedId: string | null): string | null =>
      linked.find((row) => row.id === linkedId)?.entry_number ?? null;

    return {
      ...entry,
      currency_code: await this.journalEntriesRepository.baseCurrency(),
      book_branch_name: names.get(entry.book_branch_id) ?? null,
      reverses_entry_number: numberOf(entry.reverses_entry_id),
      reversed_by_entry_number: numberOf(entry.reversed_by_entry_id),
      lines,
      group_entries: group
        .filter((item) => item.id !== entry.id)
        .map((item) => ({
          id: item.id,
          entry_number: item.entry_number,
          book_branch_id: item.book_branch_id,
          book_branch_name: names.get(item.book_branch_id) ?? null,
        })),
    };
  }

  /*
   * Owner setting `protect_current_accounts`: manual entries may not
   * touch the mother ↔ branch current accounts (1108 / 2105); those
   * move through automatic postings and transfers. Opening entries are
   * exempt (they carry the starting balances).
   */
  private async assertCurrentAccountsAllowed(
    trx: Knex.Transaction,
    accountIds: string[],
    isOpening: boolean,
  ): Promise<void> {
    if (isOpening) {
      return;
    }

    const settings = await this.fiscalService.getSettingsRow(trx);

    if (!settings.protect_current_accounts) {
      return;
    }

    const protectedIds =
      await this.journalEntriesRepository.findCurrentAccountIds(
        trx,
        accountIds,
      );

    if (protectedIds.length > 0) {
      throw new ConflictException({
        code: 'CURRENT_ACCOUNT_PROTECTED',
        message:
          'Mother / branch current accounts (1108, 2105) cannot be used in manual entries. Use a branch transfer.',
      });
    }
  }

  /*
   * POST /accounting/journal-entries — saved as draft (no ledger effect).
   */
  async createEntry(
    dto: CreateJournalEntryDto,
    user: AuthenticatedUserContext,
  ): Promise<JournalEntryDetail> {
    const actorUserId = user.claims.sub;

    this.assertEntryDate(dto.entry_date);

    const entry = await this.journalEntriesRepository.transaction(
      async (trx) => {
        const validated = await this.postingService.validateLines(
          trx,
          dto.lines,
        );
        const bookId = await this.assertOneBook(user, validated, CREATE);

        /* Z1_GLUE: refused for a branch whose ACC module is not active (when enforce_activation is on) */
        await this.activationGuard.assert(bookId, 'ACC', dto.entry_date, trx);
        await this.fiscalService.assertDatePostable(trx, dto.entry_date, {
          bookIds: [bookId],
        });
        await this.assertCurrentAccountsAllowed(
          trx,
          dto.lines.map((line) => line.account_id),
          Boolean(dto.is_opening),
        );

        if (dto.is_opening) {
          await this.assertOpeningAllowed(
            trx,
            bookId,
            dto.lines.map((line) => line.account_id),
          );
        }

        const created = await this.journalEntriesRepository.insertEntry(trx, {
          book_branch_id: bookId,
          entry_number: await this.journalEntriesRepository.nextEntryNumber(
            trx,
            dto.entry_date,
          ),
          entry_date: dto.entry_date,
          entry_type: dto.is_opening ? 'opening' : 'manual',
          status: 'draft',
          description: dto.description?.trim() || null,
          total_debit: validated.total,
          total_credit: validated.total,
          created_by: actorUserId,
        });

        await this.journalEntriesRepository.insertLines(
          trx,
          created.id,
          validated.lines,
        );

        return created;
      },
    );

    return this.getEntry(entry.id);
  }

  /*
   * PATCH /accounting/journal-entries/:id — drafts only. `lines`
   * replaces all lines.
   */
  async updateEntry(
    id: string,
    dto: UpdateJournalEntryDto,
    user: AuthenticatedUserContext,
  ): Promise<JournalEntryDetail> {
    const actorUserId = user.claims.sub;

    if (
      dto.entry_date === undefined &&
      dto.description === undefined &&
      dto.lines === undefined
    ) {
      throw new BadRequestException({
        code: 'NOTHING_TO_UPDATE',
        message: 'No changes were provided.',
      });
    }

    if (dto.entry_date !== undefined) {
      this.assertEntryDate(dto.entry_date);
    }

    await this.journalEntriesRepository.transaction(async (trx) => {
      const entry = await this.lockEntry(trx, id);

      this.assertStatus(entry, ['draft'], 'Only draft entries can be edited.');
      await this.assertBookWrite(user, entry.book_branch_id, CREATE);

      const entryDate = dto.entry_date ?? entry.entry_date;
      const lines: PostingLineInput[] =
        dto.lines ?? (await this.journalEntriesRepository.findLines(id, trx));

      const validated = await this.postingService.validateLines(trx, lines);
      const bookId = await this.assertOneBook(user, validated, CREATE);

      await this.fiscalService.assertDatePostable(trx, entryDate, {
        bookIds: [bookId],
      });
      await this.assertCurrentAccountsAllowed(
        trx,
        lines.map((line) => line.account_id),
        entry.entry_type === 'opening',
      );

      if (dto.lines !== undefined) {
        await this.journalEntriesRepository.deleteLines(trx, id);
        await this.journalEntriesRepository.insertLines(
          trx,
          id,
          validated.lines,
        );
      }

      await this.journalEntriesRepository.updateEntry(trx, id, {
        book_branch_id: bookId,
        entry_date: entryDate,
        description:
          dto.description === undefined
            ? entry.description
            : dto.description.trim() || null,
        total_debit: validated.total,
        total_credit: validated.total,
        updated_at: trx.fn.now(),
        updated_by: actorUserId,
      });
    });

    return this.getEntry(id);
  }

  /*
   * DELETE /accounting/journal-entries/:id — drafts only (never posted,
   * so no audit trail is lost).
   */
  async deleteEntry(id: string, user: AuthenticatedUserContext): Promise<void> {
    await this.journalEntriesRepository.transaction(async (trx) => {
      const entry = await this.lockEntry(trx, id);

      await this.assertBookWrite(user, entry.book_branch_id, CREATE);

      this.assertStatus(
        entry,
        ['draft'],
        'Only draft entries can be deleted. Reverse posted entries.',
      );

      await this.journalEntriesRepository.deleteEntry(trx, id);
    });
  }

  /*
   * draft → pending_approval (read-only for the creator).
   */
  async submitEntry(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<JournalEntryDetail> {
    const actorUserId = user.claims.sub;

    await this.journalEntriesRepository.transaction(async (trx) => {
      const entry = await this.lockEntry(trx, id);

      await this.assertBookWrite(user, entry.book_branch_id, CREATE);

      this.assertStatus(
        entry,
        ['draft'],
        'Only draft entries can be submitted.',
      );

      await this.revalidate(trx, entry);

      await this.journalEntriesRepository.updateEntry(trx, id, {
        status: 'pending_approval',
        submitted_at: trx.fn.now(),
        submitted_by: actorUserId,
        updated_at: trx.fn.now(),
        updated_by: actorUserId,
      });

      /*
       * NTF — to the approvers; not to the creator unless self
       * approval is allowed (BR-ACC-09).
       */
      const settings = await this.fiscalService.getSettingsRow(trx);

      await this.notifications.notify(trx, {
        type: 'journal_entry.pending',
        params: this.entryParams(entry),
        entity: this.entryEntity(entry),
        actorUserId,
        recipients: {
          permissions: [{ code: APPROVE, branchId: entry.book_branch_id }],
        },
        excludeUserIds: settings.allow_self_approval ? [] : [entry.created_by],
        groupKey: 'journal_entry.pending',
      });
    });

    return this.getEntry(id);
  }

  /*
   * pending_approval → posted. BR-ACC-09: the creator cannot approve
   * their own entry unless allow_self_approval is on.
   */
  async approveEntry(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<JournalEntryDetail> {
    const actorUserId = user.claims.sub;

    await this.journalEntriesRepository.transaction(async (trx) => {
      const entry = await this.lockEntry(trx, id);

      await this.assertBookWrite(user, entry.book_branch_id, APPROVE);

      this.assertStatus(
        entry,
        ['pending_approval'],
        'Only submitted entries can be approved.',
      );

      const settings = await this.fiscalService.getSettingsRow(trx);

      if (entry.created_by === actorUserId && !settings.allow_self_approval) {
        throw new ForbiddenException({
          code: 'SELF_APPROVAL_NOT_ALLOWED',
          message: 'You cannot approve an entry you created.',
        });
      }

      await this.assertCurrentAccountsAllowed(
        trx,
        (await this.journalEntriesRepository.findLines(id, trx)).map(
          (line) => line.account_id,
        ),
        entry.entry_type === 'opening',
      );

      const period = await this.revalidate(trx, entry);

      await this.journalEntriesRepository.updateEntry(trx, id, {
        status: 'posted',
        period_id: period.id,
        approved_at: trx.fn.now(),
        approved_by: actorUserId,
        posted_at: trx.fn.now(),
        posted_by: actorUserId,
        updated_at: trx.fn.now(),
        updated_by: actorUserId,
      });

      /* X1_REMAINING: a manual entry gets the default cost centres when it is posted (switch auto_cost_center_tagging) */
      await this.dimensionsHook.afterEntryInserted(trx, id, actorUserId);

      await this.notifications.resolve(trx, this.entryEntity(entry));

      await this.notifications.notify(trx, {
        type: 'journal_entry.approved',
        params: this.entryParams(entry),
        entity: this.entryEntity(entry),
        actorUserId,
        recipients: { userIds: [entry.created_by, entry.submitted_by] },
      });
    });

    return this.getEntry(id);
  }

  /*
   * pending_approval → draft with a mandatory reason.
   */
  async rejectEntry(
    id: string,
    dto: RejectJournalEntryDto,
    user: AuthenticatedUserContext,
  ): Promise<JournalEntryDetail> {
    const actorUserId = user.claims.sub;

    await this.journalEntriesRepository.transaction(async (trx) => {
      const entry = await this.lockEntry(trx, id);

      await this.assertBookWrite(user, entry.book_branch_id, APPROVE);

      this.assertStatus(
        entry,
        ['pending_approval'],
        'Only submitted entries can be rejected.',
      );

      await this.journalEntriesRepository.updateEntry(trx, id, {
        status: 'draft',
        rejected_at: trx.fn.now(),
        rejected_by: actorUserId,
        rejection_reason: dto.reason.trim(),
        updated_at: trx.fn.now(),
        updated_by: actorUserId,
      });

      await this.notifications.resolve(trx, this.entryEntity(entry));

      await this.notifications.notify(trx, {
        type: 'journal_entry.rejected',
        params: { ...this.entryParams(entry), reason: dto.reason.trim() },
        entity: this.entryEntity(entry),
        actorUserId,
        recipients: { userIds: [entry.created_by, entry.submitted_by] },
      });
    });

    return this.getEntry(id);
  }

  /*
   * FR-ACC-009 — posted → reversed + a new posted reversal entry with
   * debit/credit swapped. The reversal date defaults to today, so a
   * locked period is never touched.
   */
  async reverseEntry(
    id: string,
    dto: ReverseJournalEntryDto,
    user: AuthenticatedUserContext,
  ): Promise<JournalEntryDetail> {
    const actorUserId = user.claims.sub;

    if (dto.reversal_date !== undefined) {
      this.assertEntryDate(dto.reversal_date);
    }

    const reversal = await this.journalEntriesRepository.transaction(
      async (trx) => {
        const entry = await this.lockEntry(trx, id);

        await this.assertBookWrite(user, entry.book_branch_id, VOID);
        this.assertReversible(entry);

        /*
         * ACC-ENT — an operation across books is reversed in every book.
         */
        const group = entry.posting_group_id
          ? await this.journalEntriesRepository.findGroup(
              entry.posting_group_id,
              trx,
            )
          : [entry];
        const reason = dto.reason.trim();
        const reversalDate =
          dto.reversal_date ?? (await this.fiscalService.today(trx));
        const reversalGroup = entry.posting_group_id ? randomUUID() : null;
        let requested: JournalEntry | undefined;

        for (const member of group) {
          const locked =
            member.id === entry.id
              ? entry
              : await this.lockEntry(trx, member.id);

          this.assertReversible(locked);
          await this.fiscalService.assertYearNotClosed(
            trx,
            locked.book_branch_id,
            String(locked.entry_date).slice(0, 10),
          );

          const lines = await this.journalEntriesRepository.findLines(
            locked.id,
            trx,
          );

          const created = await this.postingService.postEntry(
            trx,
            {
              entry_date: reversalDate,
              entry_type: 'reversal',
              description: `Reversal of ${locked.entry_number}: ${reason}`,
              reverses_entry_id: locked.id,
              posting_group_id: reversalGroup,
              /* ACC-FX: the same rate as the original entry */
              precomputed_fx: {
                has_fx: locked.has_fx,
                fx_is_stale: locked.fx_is_stale,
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
            { skipAccountChecks: true },
          );

          await this.journalEntriesRepository.updateEntry(trx, locked.id, {
            status: 'reversed',
            reversed_by_entry_id: created.id,
            reversed_at: trx.fn.now(),
            reversed_by: actorUserId,
            reversal_reason: reason,
            updated_at: trx.fn.now(),
            updated_by: actorUserId,
          });

          if (locked.id === entry.id) requested = created;
        }

        return requested as JournalEntry;
      },
    );

    return this.getEntry(reversal.id);
  }

  /*
   * The opening-balances entry: one per book (a reversed one can be
   * entered again) and balance-sheet accounts only.
   */
  private async assertOpeningAllowed(
    trx: Knex.Transaction,
    bookId: string,
    accountIds: string[],
  ): Promise<void> {
    if (await this.journalEntriesRepository.findActiveOpening(trx, bookId)) {
      throw new ConflictException({
        code: 'OPENING_ENTRY_EXISTS',
        message: 'This book already has an opening-balances entry.',
        book_branch_id: bookId,
      });
    }

    const resultAccount = await trx('acc_accounts')
      .withSchema('app')
      .select('code')
      .whereIn('id', accountIds)
      .where('statement', 'income_statement')
      .first<{ code: string } | undefined>();

    if (resultAccount) {
      throw new UnprocessableEntityException({
        code: 'OPENING_BALANCE_SHEET_ONLY',
        message: 'An opening-balances entry uses balance-sheet accounts only.',
        account_code: resultAccount.code,
      });
    }
  }

  private assertReversible(entry: JournalEntry): void {
    if (entry.status === 'reversed') {
      throw new ConflictException({
        code: 'ENTRY_ALREADY_REVERSED',
        message: 'This entry was already reversed.',
        reversed_by_entry_id: entry.reversed_by_entry_id,
      });
    }

    this.assertStatus(
      entry,
      ['posted'],
      'Only posted entries can be reversed.',
    );

    /*
     * The closing entry is undone only by the formal reopen of the year.
     */
    if (entry.entry_type === 'closing') {
      throw new UnprocessableEntityException({
        code: 'CLOSING_ENTRY_PROTECTED',
        message:
          'A closing entry is reversed only by the formal reopen of its fiscal year.',
      });
    }

    if (entry.entry_type === 'reversal') {
      throw new UnprocessableEntityException({
        code: 'REVERSAL_ENTRY_CANNOT_BE_REVERSED',
        message: 'A reversal entry cannot be reversed.',
      });
    }

    /*
     * Phase 3d — an inventory entry follows its stock movement:
     * reverse the movement instead, so stock and ledger stay equal.
     */
    if (entry.entry_type === 'inventory') {
      throw new UnprocessableEntityException({
        code: 'SOURCE_ENTRY_CANNOT_BE_REVERSED',
        message:
          'Automatic inventory entries are reversed by reversing the stock movement.',
        source_module: entry.source_module,
        source_event_id: entry.source_event_id,
      });
    }
  }

  /*
   * ACC-ENT — a manual entry belongs to one book (the book of its
   * accounts); the user must be allowed to write in it.
   */
  private async assertOneBook(
    user: AuthenticatedUserContext,
    validated: ValidatedLines,
    permission: string,
  ): Promise<string> {
    const books = [...new Set(validated.books)];

    if (books.length !== 1) {
      throw new UnprocessableEntityException({
        code: 'JOURNAL_ENTRY_MIXED_BOOKS',
        message:
          'All lines of a manual entry must use accounts of the same book.',
        book_branch_ids: books,
      });
    }

    const bookId = books[0];

    await this.assertBookWrite(user, bookId, permission);

    return bookId;
  }

  private async assertBookWrite(
    user: AuthenticatedUserContext,
    bookId: string,
    permission: string,
  ): Promise<void> {
    this.access.assertWrite(
      user,
      permission,
      bookId,
      await this.booksService.motherBranchIdOrNull(),
    );
  }

  /*
   * Accounts / period may have changed since the draft was saved.
   */
  private async revalidate(
    trx: Knex.Transaction,
    entry: JournalEntry,
  ): Promise<AccPeriod> {
    const lines = await this.journalEntriesRepository.findLines(entry.id, trx);

    await this.postingService.validateLines(trx, lines);

    return this.fiscalService.assertDatePostable(trx, entry.entry_date, {
      bookIds: [entry.book_branch_id],
    });
  }

  private entryEntity(entry: JournalEntry): {
    kind: string;
    id: string;
    label: string;
  } {
    return { kind: 'journal_entry', id: entry.id, label: entry.entry_number };
  }

  private entryParams(entry: JournalEntry): Record<string, unknown> {
    return {
      entry_number: entry.entry_number,
      entry_date: String(entry.entry_date).slice(0, 10),
      total: Number(entry.total_debit).toFixed(2),
      description: entry.description,
    };
  }

  private async lockEntry(
    trx: Knex.Transaction,
    id: string,
  ): Promise<JournalEntry> {
    const entry = await this.journalEntriesRepository.lockById(trx, id);

    if (!entry) {
      throw this.entryNotFound();
    }

    return entry;
  }

  private assertStatus(
    entry: JournalEntry,
    allowed: JournalEntryStatus[],
    message: string,
  ): void {
    if (!allowed.includes(entry.status)) {
      throw new ConflictException({
        code: 'INVALID_ENTRY_STATUS',
        message,
        status: entry.status,
      });
    }
  }

  private assertEntryDate(date: string): void {
    if (!isValidDate(date)) {
      throw new UnprocessableEntityException({
        code: 'INVALID_ENTRY_DATE',
        message: 'Dates must be real dates in YYYY-MM-DD format.',
      });
    }
  }

  private entryNotFound(): NotFoundException {
    return new NotFoundException({
      code: 'JOURNAL_ENTRY_NOT_FOUND',
      message: 'Journal entry was not found.',
    });
  }
}
