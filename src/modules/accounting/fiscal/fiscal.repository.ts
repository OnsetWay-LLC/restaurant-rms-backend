import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';

import type { PeriodRange } from './fiscal-calendar';
import type {
  AccPeriod,
  AccSettings,
  CountRow,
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
  ): Promise<PendingEntryRow[]> {
    return trx<PendingEntryRow>('acc_journal_entries')
      .withSchema(APP_SCHEMA)
      .select('id', 'entry_number', 'status', 'entry_date')
      .whereIn('status', ['draft', 'pending_approval'])
      .whereBetween('entry_date', [startDate, endDate])
      .orderBy('entry_number', 'asc');
  }
}
