import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';

import type { PeriodRange } from './fiscal-calendar';
import type {
  AccPeriod,
  AccSettings,
  CountRow,
  FiscalYearCloseEventRow,
  FiscalYearCloseRow,
  PendingEntryRow,
  UpdateAccSettingsRecord,
} from './fiscal.types';

const APP_SCHEMA = 'app';

@Injectable()
export class FiscalRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  connection(): Knex {
    return this.databaseService.getConnection();
  }

  transaction<T>(handler: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
    return this.databaseService.getConnection().transaction(handler);
  }

  async getSettings(trx?: Knex.Transaction): Promise<AccSettings> {
    const knex = trx ?? this.databaseService.getConnection();

    const row = await knex<AccSettings>('acc_settings')
      .withSchema(APP_SCHEMA)
      .where({ id: 1 })
      .first();

    if (!row) {
      throw new Error('acc_settings row is missing.');
    }

    return row;
  }

  async updateSettings(
    trx: Knex.Transaction,
    data: UpdateAccSettingsRecord,
    actorUserId: string,
  ): Promise<void> {
    await trx('acc_settings')
      .withSchema(APP_SCHEMA)
      .where({ id: 1 })
      .update({
        ...data,
        updated_at: trx.fn.now(),
        updated_by: actorUserId,
      });
  }

  /*
   * Serializes settings changes against period creation.
   */
  lockSettings(trx: Knex.Transaction): Promise<AccSettings | undefined> {
    return trx<AccSettings>('acc_settings')
      .withSchema(APP_SCHEMA)
      .where({ id: 1 })
      .forUpdate()
      .first();
  }

  async countPeriods(trx?: Knex.Transaction): Promise<number> {
    const knex = trx ?? this.databaseService.getConnection();

    const rows = await knex('acc_periods')
      .withSchema(APP_SCHEMA)
      .count<CountRow[]>('* as count');

    return Number(rows[0]?.count ?? 0);
  }

  async countEntries(trx?: Knex.Transaction): Promise<number> {
    const knex = trx ?? this.databaseService.getConnection();

    const rows = await knex('acc_journal_entries')
      .withSchema(APP_SCHEMA)
      .count<CountRow[]>('* as count');

    return Number(rows[0]?.count ?? 0);
  }

  async insertPeriods(
    trx: Knex.Transaction,
    ranges: PeriodRange[],
  ): Promise<void> {
    await trx('acc_periods')
      .withSchema(APP_SCHEMA)
      .insert(ranges)
      .onConflict(['fiscal_year', 'period_number'])
      .ignore();
  }

  /*
   * FOR SHARE: posting waits for a concurrent close, and a close waits
   * for running postings.
   */
  findPeriodByStartForShare(
    trx: Knex.Transaction,
    startDate: string,
  ): Promise<AccPeriod | undefined> {
    return trx<AccPeriod>('acc_periods')
      .withSchema(APP_SCHEMA)
      .where({ start_date: startDate })
      .forShare()
      .first();
  }

  findPeriodById(
    id: string,
    trx?: Knex.Transaction,
  ): Promise<AccPeriod | undefined> {
    const knex = trx ?? this.databaseService.getConnection();

    return knex<AccPeriod>('acc_periods')
      .withSchema(APP_SCHEMA)
      .where({ id })
      .first();
  }

  lockPeriodById(
    trx: Knex.Transaction,
    id: string,
  ): Promise<AccPeriod | undefined> {
    return trx<AccPeriod>('acc_periods')
      .withSchema(APP_SCHEMA)
      .where({ id })
      .forUpdate()
      .first();
  }

  findPeriodsByYear(fiscalYear: number): Promise<AccPeriod[]> {
    return this.databaseService
      .getConnection()<AccPeriod>('acc_periods')
      .withSchema(APP_SCHEMA)
      .where({ fiscal_year: fiscalYear })
      .orderBy('period_number', 'asc');
  }

  async updatePeriod(
    trx: Knex.Transaction,
    id: string,
    data: Record<string, unknown>,
  ): Promise<AccPeriod> {
    const [row] = await trx('acc_periods')
      .withSchema(APP_SCHEMA)
      .where({ id })
      .update(data)
      .returning<AccPeriod[]>('*');

    if (!row) {
      throw new Error('Failed to update period.');
    }

    return row;
  }

  /*
   * FR-ACC-025 — documents that block closing the period.
   */
  findPendingEntries(
    trx: Knex.Transaction,
    startDate: string,
    endDate: string,
    /* a year close is per book: only that book's drafts block it */
    bookBranchId?: string,
  ): Promise<PendingEntryRow[]> {
    const query = trx('acc_journal_entries')
      .withSchema(APP_SCHEMA)
      .select<PendingEntryRow[]>('id', 'entry_number', 'status', 'entry_date')
      .whereIn('status', ['draft', 'pending_approval'])
      .whereBetween('entry_date', [startDate, endDate])
      .orderBy('entry_number', 'asc');

    if (bookBranchId) query.where({ book_branch_id: bookBranchId });

    return query;
  }

  /* ------------------------ fiscal year closes ----------------------- */

  findYearClosesForBooks(
    trx: Knex.Transaction,
    bookIds: string[],
    fiscalYear: number,
  ): Promise<FiscalYearCloseRow[]> {
    return trx<FiscalYearCloseRow>('acc_fiscal_year_closes')
      .withSchema(APP_SCHEMA)
      .whereIn('book_branch_id', bookIds)
      .where({ fiscal_year: fiscalYear })
      .forShare();
  }

  findYearClosesByIdForShare(
    trx: Knex.Transaction,
    id: string,
  ): Promise<FiscalYearCloseRow[]> {
    return trx<FiscalYearCloseRow>('acc_fiscal_year_closes')
      .withSchema(APP_SCHEMA)
      .where({ id })
      .forShare();
  }

  /* any book with this fiscal year closed (or waiting to be reopened) */
  findFrozenYearClose(
    trx: Knex.Transaction,
    fiscalYear: number,
  ): Promise<FiscalYearCloseRow | undefined> {
    return trx<FiscalYearCloseRow>('acc_fiscal_year_closes')
      .withSchema(APP_SCHEMA)
      .where({ fiscal_year: fiscalYear })
      .whereIn('status', ['closed', 'reopen_requested'])
      .first();
  }

  findYearCloseById(
    id: string,
    trx?: Knex.Transaction,
  ): Promise<FiscalYearCloseRow | undefined> {
    const knex = trx ?? this.databaseService.getConnection();

    return knex<FiscalYearCloseRow>('acc_fiscal_year_closes')
      .withSchema(APP_SCHEMA)
      .where({ id })
      .first();
  }

  lockYearCloseById(
    trx: Knex.Transaction,
    id: string,
  ): Promise<FiscalYearCloseRow | undefined> {
    return trx<FiscalYearCloseRow>('acc_fiscal_year_closes')
      .withSchema(APP_SCHEMA)
      .where({ id })
      .forUpdate()
      .first();
  }

  lockYearCloseByBookYear(
    trx: Knex.Transaction,
    bookBranchId: string,
    fiscalYear: number,
  ): Promise<FiscalYearCloseRow | undefined> {
    return trx<FiscalYearCloseRow>('acc_fiscal_year_closes')
      .withSchema(APP_SCHEMA)
      .where({ book_branch_id: bookBranchId, fiscal_year: fiscalYear })
      .forUpdate()
      .first();
  }

  listYearCloses(filters: {
    bookBranchId?: string;
    fiscalYear?: number;
    status?: string;
  }): Promise<FiscalYearCloseRow[]> {
    const query = this.databaseService
      .getConnection()<FiscalYearCloseRow>('acc_fiscal_year_closes')
      .withSchema(APP_SCHEMA)
      .orderBy([
        { column: 'fiscal_year', order: 'desc' },
        { column: 'updated_at', order: 'desc' },
      ]);

    if (filters.bookBranchId) {
      query.where({ book_branch_id: filters.bookBranchId });
    }
    if (filters.fiscalYear) query.where({ fiscal_year: filters.fiscalYear });
    if (filters.status) {
      query.where({ status: filters.status as FiscalYearCloseRow['status'] });
    }

    return query;
  }

  async insertYearClose(
    trx: Knex.Transaction,
    data: Record<string, unknown>,
  ): Promise<FiscalYearCloseRow> {
    const [row] = await trx('acc_fiscal_year_closes')
      .withSchema(APP_SCHEMA)
      .insert(data)
      .returning<FiscalYearCloseRow[]>('*');

    if (!row) throw new Error('Failed to create the year close request.');

    return row;
  }

  async updateYearClose(
    trx: Knex.Transaction,
    id: string,
    data: Record<string, unknown>,
  ): Promise<FiscalYearCloseRow> {
    const [row] = await trx('acc_fiscal_year_closes')
      .withSchema(APP_SCHEMA)
      .where({ id })
      .update({ ...data, updated_at: trx.fn.now() })
      .returning<FiscalYearCloseRow[]>('*');

    if (!row) throw new Error('Failed to update the year close.');

    return row;
  }

  async insertYearCloseEvent(
    trx: Knex.Transaction,
    data: {
      close_id: string;
      event_type: string;
      actor_id: string | null;
      note?: string | null;
      payload?: Record<string, unknown> | null;
    },
  ): Promise<void> {
    await trx('acc_fiscal_year_close_events')
      .withSchema(APP_SCHEMA)
      .insert({
        close_id: data.close_id,
        event_type: data.event_type,
        actor_id: data.actor_id,
        note: data.note ?? null,
        payload: data.payload ? JSON.stringify(data.payload) : null,
      });
  }

  listYearCloseEvents(closeId: string): Promise<FiscalYearCloseEventRow[]> {
    return this.databaseService
      .getConnection()<FiscalYearCloseEventRow>('acc_fiscal_year_close_events')
      .withSchema(APP_SCHEMA)
      .where({ close_id: closeId })
      .orderBy('occurred_at', 'asc');
  }
}
