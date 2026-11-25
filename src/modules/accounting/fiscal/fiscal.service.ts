import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import { fetchRestaurantToday } from '../../inventory/batches/batch-status';
import { NotificationsService } from '../../notifications/notifications.service';

import type { ListPeriodsQueryDto } from './dto/list-periods-query.dto';
import type { ReopenPeriodDto } from './dto/reopen-period.dto';
import type { UpdateAccSettingsDto } from './dto/update-acc-settings.dto';

import {
  editableUntil,
  fiscalYearOf,
  fiscalYearPeriods,
  periodForDate,
} from './fiscal-calendar';

import {
  closedBooksOf,
  hierarchicalCloseEnforced,
  markHeadOffice,
  unclosedBranches,
} from './branch-close.guard';
import { FiscalRepository } from './fiscal.repository';

import type {
  AccPeriod,
  AccPeriodView,
  AccSettings,
  AccSettingsView,
  FiscalYearView,
  PostableOptions,
  UpdateAccSettingsRecord,
} from './fiscal.types';

@Injectable()
export class FiscalService {
  constructor(
    private readonly fiscalRepository: FiscalRepository,
    private readonly notifications: NotificationsService,
  ) {}

  today(trx?: Knex.Transaction): Promise<string> {
    return fetchRestaurantToday(trx ?? this.fiscalRepository.connection());
  }

  /*
   * First day of the fiscal year a date falls in; null while the owner
   * has not set the start month yet.
   */
  async fiscalYearStart(
    date: string,
    trx?: Knex.Transaction,
  ): Promise<string | null> {
    const settings = await this.fiscalRepository.getSettings(trx);
    const startMonth = settings.fiscal_year_start_month;

    if (!startMonth) return null;

    const { fiscal_year: fiscalYear } = periodForDate(date, startMonth);

    return fiscalYearPeriods(fiscalYear, startMonth)[0].start_date;
  }

  /*
   * One date policy for every accounting report (FR-ACC-012): a report
   * never looks past today in the restaurant timezone. No `to` → today;
   * a future `to` → today (`clamped`), so posted entries dated ahead of
   * today only appear once their date arrives. Entries are never blocked
   * from being dated in the future; only the reports stop at today.
   * `from` after the effective end is rejected.
   */
  async reportEnd(
    requested: string | undefined,
    from?: string,
    trx?: Knex.Transaction,
  ): Promise<{ to: string; requested_to: string | null; clamped: boolean }> {
    const today = await this.today(trx);
    const clamped = requested !== undefined && requested > today;
    const to = requested === undefined || clamped ? today : requested;

    if (from && from > to) {
      throw new UnprocessableEntityException({
        code: 'INVALID_DATE_RANGE',
        message: '`from` must be on or before the report end date.',
        from,
        to,
        today,
      });
    }

    return { to, requested_to: requested ?? null, clamped };
  }

  /*
   * GET /accounting/settings
   */
  async getSettings(): Promise<AccSettingsView> {
    const settings = await this.fiscalRepository.getSettings();

    return this.toSettingsView(settings, await this.today());
  }

  /*
   * PUT /accounting/settings
   * Team lead decision: the owner sets the fiscal year start month.
   * It cannot change once periods exist (history would shift).
   */
  async updateSettings(
    dto: UpdateAccSettingsDto,
    actorUserId: string,
  ): Promise<AccSettingsView> {
    await this.fiscalRepository.transaction(async (trx) => {
      const settings = await this.fiscalRepository.lockSettings(trx);

      if (!settings) {
        throw new Error('acc_settings row is missing.');
      }

      const changes: UpdateAccSettingsRecord = {};

      if (
        dto.fiscal_year_start_month !== undefined &&
        dto.fiscal_year_start_month !== settings.fiscal_year_start_month
      ) {
        if ((await this.fiscalRepository.countPeriods(trx)) > 0) {
          throw new ConflictException({
            code: 'FISCAL_YEAR_START_LOCKED',
            message:
              'The fiscal year start cannot change after periods were created.',
          });
        }

        changes.fiscal_year_start_month = dto.fiscal_year_start_month;
      }

      if (
        dto.allow_self_approval !== undefined &&
        dto.allow_self_approval !== settings.allow_self_approval
      ) {
        changes.allow_self_approval = dto.allow_self_approval;
      }

      if (
        dto.payroll_posting_mode !== undefined &&
        dto.payroll_posting_mode !== settings.payroll_posting_mode
      ) {
        changes.payroll_posting_mode = dto.payroll_posting_mode;
      }

      if (
        dto.protect_current_accounts !== undefined &&
        dto.protect_current_accounts !== settings.protect_current_accounts
      ) {
        changes.protect_current_accounts = dto.protect_current_accounts;
      }

      if (Object.keys(changes).length === 0) {
        throw new BadRequestException({
          code: 'NOTHING_TO_UPDATE',
          message: 'No changes were provided.',
        });
      }

      await this.fiscalRepository.updateSettings(trx, changes, actorUserId);

      /*
       * Create the current fiscal year's 12 periods right away.
       */
      if (changes.fiscal_year_start_month !== undefined) {
        const today = await this.today(trx);

        await this.fiscalRepository.insertPeriods(
          trx,
          fiscalYearPeriods(
            fiscalYearOf(today, changes.fiscal_year_start_month),
            changes.fiscal_year_start_month,
          ),
        );
      }
    });

    return this.getSettings();
  }

  /*
   * GET /accounting/periods?fiscal_year= (default: current fiscal year)
   */
  async listPeriods(query: ListPeriodsQueryDto): Promise<FiscalYearView> {
    const settings = await this.fiscalRepository.getSettings();
    const startMonth = this.requireStartMonth(settings);
    const today = await this.today();

    const fiscalYear = query.fiscal_year ?? fiscalYearOf(today, startMonth);
    const ranges = fiscalYearPeriods(fiscalYear, startMonth);
    const periods = await this.fiscalRepository.findPeriodsByYear(fiscalYear);

    return {
      fiscal_year: fiscalYear,
      start_date: ranges[0].start_date,
      end_date: ranges[11].end_date,
      periods: periods.map((period) =>
        this.toPeriodView(period, settings, today),
      ),
    };
  }

  /*
   * FR-ACC-025 — POST /accounting/periods/:id/actions/close
   */
  async closePeriod(id: string, actorUserId: string): Promise<AccPeriodView> {
    const settings = await this.fiscalRepository.getSettings();

    const period = await this.fiscalRepository.transaction(async (trx) => {
      const current = await this.fiscalRepository.lockPeriodById(trx, id);

      if (!current) {
        throw this.periodNotFound();
      }

      if (current.status === 'closed') {
        throw new ConflictException({
          code: 'PERIOD_ALREADY_CLOSED',
          message: 'The period is already closed.',
        });
      }

      const today = await this.today(trx);

      if (today <= current.end_date) {
        throw new UnprocessableEntityException({
          code: 'PERIOD_NOT_ENDED',
          message: 'A period can be closed only after its last day.',
          end_date: current.end_date,
        });
      }

      const pending = await this.fiscalRepository.findPendingEntries(
        trx,
        current.start_date,
        current.end_date,
      );

      if (pending.length > 0) {
        throw new UnprocessableEntityException({
          code: 'PERIOD_HAS_PENDING_ENTRIES',
          message: 'Post, reject or delete the pending entries first.',
          entries: pending,
        });
      }

      /*
       * Z2_FIN / BR-ORG-13 - the company-wide period closes last: every
       * branch must be closed first (switch org_settings
       * .hierarchical_close_enforced).
       */
      if (await hierarchicalCloseEnforced(trx)) {
        const open = await unclosedBranches(trx, id);

        if (open.length > 0) {
          throw new ConflictException({
            code: 'PERIOD_BRANCHES_NOT_CLOSED',
            message: 'Close the branches of this period first (BR-ORG-13).',
            branches: open,
          });
        }
      }

      const closed = await this.fiscalRepository.updatePeriod(trx, id, {
        status: 'closed',
        closed_at: trx.fn.now(),
        closed_by: actorUserId,
      });

      await markHeadOffice(trx, id, 'closed', actorUserId);

      /*
       * NTF — everyone who posts or follows the periods.
       */
      await this.notifications.notify(trx, {
        type: 'accounting.period_closed',
        params: {
          fiscal_year: current.fiscal_year,
          period_number: current.period_number,
          start_date: String(current.start_date).slice(0, 10),
          end_date: String(current.end_date).slice(0, 10),
        },
        entity: {
          kind: 'accounting_period',
          id: current.id,
          label: `${current.fiscal_year}-${String(current.period_number).padStart(2, '0')}`,
        },
        actorUserId,
        recipients: {
          permissions: [
            { code: 'acc.period.view', branchId: null },
            { code: 'acc.journal-entry.create', branchId: null },
          ],
        },
      });

      return closed;
    });

    return this.toPeriodView(period, settings, await this.today());
  }

  /*
   * POST /accounting/periods/:id/actions/reopen
   * Allowed only inside the grace window; after it the period is
   * locked and corrections go through reversing entries.
   */
  async reopenPeriod(
    id: string,
    dto: ReopenPeriodDto,
    actorUserId: string,
  ): Promise<AccPeriodView> {
    const settings = await this.fiscalRepository.getSettings();

    const period = await this.fiscalRepository.transaction(async (trx) => {
      const current = await this.fiscalRepository.lockPeriodById(trx, id);

      if (!current) {
        throw this.periodNotFound();
      }

      if (current.status === 'open') {
        throw new ConflictException({
          code: 'PERIOD_NOT_CLOSED',
          message: 'The period is already open.',
        });
      }

      const frozenYear = await this.fiscalRepository.findFrozenYearClose(
        trx,
        current.fiscal_year,
      );

      if (frozenYear) {
        throw new ConflictException({
          code: 'FISCAL_YEAR_CLOSED',
          message:
            'The fiscal year of this period is closed. Reopen the year formally instead of the period.',
          fiscal_year: current.fiscal_year,
          year_close_id: frozenYear.id,
        });
      }

      const until = editableUntil(
        current.end_date,
        settings.posting_grace_months,
      );

      if ((await this.today(trx)) > until) {
        throw new ConflictException({
          code: 'PERIOD_LOCKED',
          message: 'The grace window of this period has ended.',
          editable_until: until,
        });
      }

      const reopened = await this.fiscalRepository.updatePeriod(trx, id, {
        status: 'open',
        reopened_at: trx.fn.now(),
        reopened_by: actorUserId,
        reopen_reason: dto.reason.trim(),
      });

      await markHeadOffice(trx, id, 'reopened', actorUserId, dto.reason.trim());

      return reopened;
    });

    return this.toPeriodView(period, settings, await this.today());
  }

  /*
   * Used by posting: the entry date must fall in an open period that is
   * still inside its grace window. Creates the fiscal year's periods on
   * first use and holds a share lock until the transaction ends.
   */
  async assertDatePostable(
    trx: Knex.Transaction,
    entryDate: string,
    options: PostableOptions = {},
  ): Promise<AccPeriod> {
    const settings = await this.fiscalRepository.getSettings(trx);
    const startMonth = this.requireStartMonth(settings);
    const range = periodForDate(entryDate, startMonth);

    await this.fiscalRepository.insertPeriods(
      trx,
      fiscalYearPeriods(range.fiscal_year, startMonth),
    );

    const period = await this.fiscalRepository.findPeriodByStartForShare(
      trx,
      range.start_date,
    );

    if (!period) {
      throw new Error(`Period starting ${range.start_date} is missing.`);
    }

    /*
     * The closing entry of a year: allowed only while the year-close
     * service holds the request, on the last day of that year. It does
     * not depend on the period being open or on the grace window.
     */
    if (options.officialClose) {
      await this.assertOfficialClose(
        trx,
        options.officialClose.closeId,
        options.officialClose.action,
        range.fiscal_year,
        String(entryDate).slice(0, 10),
        String(period.end_date).slice(0, 10),
      );

      return period;
    }

    /*
     * A closed year is frozen for every book it was closed for. A
     * reopened year (formal correction window) accepts postings even
     * when its periods are closed or past the grace window, until it
     * is closed again.
     */
    let yearReopened = false;

    if (options.bookIds && options.bookIds.length > 0) {
      const closes = await this.fiscalRepository.findYearClosesForBooks(
        trx,
        options.bookIds,
        range.fiscal_year,
      );
      const frozen = closes.find(
        (row) => row.status === 'closed' || row.status === 'reopen_requested',
      );

      if (frozen) {
        throw new ConflictException({
          code: 'FISCAL_YEAR_CLOSED',
          message:
            'This fiscal year is closed for the book. Corrections need a formal reopen of the year.',
          fiscal_year: range.fiscal_year,
          book_branch_id: frozen.book_branch_id,
          year_close_id: frozen.id,
        });
      }

      yearReopened = options.bookIds.every((bookId) =>
        closes.some(
          (row) => row.book_branch_id === bookId && row.status === 'reopened',
        ),
      );
    }

    if (yearReopened) {
      return period;
    }

    if (period.status === 'closed') {
      throw new ConflictException({
        code: 'PERIOD_CLOSED',
        message: 'The period of this date is closed.',
        period_id: period.id,
      });
    }

    /* Z2_FIN: a branch that closed its period no longer accepts postings */
    const closedBooks = await closedBooksOf(
      trx,
      period.id,
      options.bookIds ?? [],
    );

    if (closedBooks.length > 0) {
      throw new ConflictException({
        code: 'PERIOD_CLOSED',
        message: 'The period of this date is closed for the branch.',
        period_id: period.id,
        branch_id: closedBooks[0].branch_id,
      });
    }

    const until = editableUntil(period.end_date, settings.posting_grace_months);

    if ((await this.today(trx)) > until) {
      throw new ConflictException({
        code: 'PERIOD_LOCKED',
        message: 'The period of this date is locked.',
        period_id: period.id,
        editable_until: until,
      });
    }

    return period;
  }

  /*
   * A closed year of the book (used to protect reversals of its entries).
   */
  async assertYearNotClosed(
    trx: Knex.Transaction,
    bookId: string,
    entryDate: string,
  ): Promise<void> {
    const settings = await this.fiscalRepository.getSettings(trx);
    const startMonth = this.requireStartMonth(settings);
    const { fiscal_year: fiscalYear } = periodForDate(entryDate, startMonth);
    const closes = await this.fiscalRepository.findYearClosesForBooks(
      trx,
      [bookId],
      fiscalYear,
    );
    const frozen = closes.find(
      (row) => row.status === 'closed' || row.status === 'reopen_requested',
    );

    if (frozen) {
      throw new ConflictException({
        code: 'FISCAL_YEAR_CLOSED',
        message:
          'This entry belongs to a closed fiscal year. Reopen the year formally to correct it.',
        fiscal_year: fiscalYear,
        book_branch_id: bookId,
        year_close_id: frozen.id,
      });
    }
  }

  private async assertOfficialClose(
    trx: Knex.Transaction,
    closeId: string,
    action: 'close' | 'reopen',
    fiscalYear: number,
    entryDate: string,
    periodEnd: string,
  ): Promise<void> {
    const [row] = await this.fiscalRepository.findYearClosesByIdForShare(
      trx,
      closeId,
    );

    const periods = fiscalYearPeriods(
      fiscalYear,
      (await this.fiscalRepository.getSettings(trx))
        .fiscal_year_start_month as number,
    );
    const yearEnd = periods[11].end_date;

    if (
      !row ||
      row.status !== (action === 'close' ? 'requested' : 'reopen_requested') ||
      row.fiscal_year !== fiscalYear ||
      entryDate !== yearEnd ||
      periodEnd !== yearEnd
    ) {
      throw new ConflictException({
        code: 'CLOSING_ENTRY_NOT_AUTHORIZED',
        message:
          'A closing entry (or its reversal) can be posted only by the approval of a year-close (or reopen) request, dated the last day of that year.',
      });
    }
  }

  /*
   * Reversing a posted entry (never adding or editing): allowed for any
   * period of a fiscal year until `posting_grace_months` after that
   * year ends. After that, corrections wait for the adjustments module.
   */
  async assertReversalWindow(
    trx: Knex.Transaction,
    entryDate: string,
  ): Promise<void> {
    const settings = await this.fiscalRepository.getSettings(trx);
    const startMonth = this.requireStartMonth(settings);
    const { fiscal_year: fiscalYear } = periodForDate(entryDate, startMonth);
    const yearEnd = fiscalYearPeriods(fiscalYear, startMonth)[11].end_date;
    const until = editableUntil(yearEnd, settings.posting_grace_months);

    if ((await this.today(trx)) > until) {
      throw new ConflictException({
        code: 'REVERSAL_WINDOW_ENDED',
        message: 'The reversal window of the entry fiscal year has ended.',
        fiscal_year: fiscalYear,
        editable_until: until,
      });
    }
  }

  getSettingsRow(trx?: Knex.Transaction): Promise<AccSettings> {
    return this.fiscalRepository.getSettings(trx);
  }

  private requireStartMonth(settings: AccSettings): number {
    if (settings.fiscal_year_start_month === null) {
      throw new UnprocessableEntityException({
        code: 'FISCAL_YEAR_NOT_CONFIGURED',
        message: 'Set the fiscal year start month first.',
      });
    }

    return settings.fiscal_year_start_month;
  }

  private toSettingsView(
    settings: AccSettings,
    today: string,
  ): AccSettingsView {
    return {
      is_configured: settings.fiscal_year_start_month !== null,
      fiscal_year_start_month: settings.fiscal_year_start_month,
      posting_grace_months: settings.posting_grace_months,
      allow_self_approval: settings.allow_self_approval,
      payroll_posting_mode: settings.payroll_posting_mode,
      protect_current_accounts: settings.protect_current_accounts,
      current_fiscal_year:
        settings.fiscal_year_start_month === null
          ? null
          : fiscalYearOf(today, settings.fiscal_year_start_month),
      updated_at: settings.updated_at,
      updated_by: settings.updated_by,
    };
  }

  private toPeriodView(
    period: AccPeriod,
    settings: AccSettings,
    today: string,
  ): AccPeriodView {
    const until = editableUntil(period.end_date, settings.posting_grace_months);

    return {
      ...period,
      editable_until: until,
      is_locked: today > until,
    };
  }

  private periodNotFound(): NotFoundException {
    return new NotFoundException({
      code: 'PERIOD_NOT_FOUND',
      message: 'Period was not found.',
    });
  }
}
