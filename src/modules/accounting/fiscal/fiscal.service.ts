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

import { FiscalRepository } from './fiscal.repository';

import type {
  AccPeriod,
  AccPeriodView,
  AccSettings,
  AccSettingsView,
  FiscalYearView,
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

      const closed = await this.fiscalRepository.updatePeriod(trx, id, {
        status: 'closed',
        closed_at: trx.fn.now(),
        closed_by: actorUserId,
      });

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

      return this.fiscalRepository.updatePeriod(trx, id, {
        status: 'open',
        reopened_at: trx.fn.now(),
        reopened_by: actorUserId,
        reopen_reason: dto.reason.trim(),
      });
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

    if (period.status === 'closed') {
      throw new ConflictException({
        code: 'PERIOD_CLOSED',
        message: 'The period of this date is closed.',
        period_id: period.id,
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
