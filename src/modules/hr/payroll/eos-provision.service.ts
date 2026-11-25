import { Injectable, UnprocessableEntityException } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { BooksService } from '../../accounting/books/books.service';
import type { PostingLineInput } from '../../accounting/journal-entries/journal-entries.types';
import { PostingService } from '../../accounting/journal-entries/posting.service';
import { MappingsService } from '../../accounting/mappings/mappings.service';

import { EndOfServiceService } from './end-of-service.service';

const APP = 'app';
const ALL_BRANCHES: DataScope = {
  all_branches: true,
  branch_ids: [],
  excluded_branch_ids: [],
};

interface EmployeeRow {
  id: string;
  employee_code: string;
  branch_id: string | null;
}

export interface EosProvisionRow {
  id: string;
  employee_id: string;
  period: string;
  required_amount: string;
  booked_before: string;
  posted_amount: string;
  journal_entry_id: string | null;
}

export interface EosProvisionRunResult {
  period: string;
  employees_processed: number;
  employees_skipped: number;
  total_posted: string;
  journal_entry_ids: string[];
}

function lastDayOf(period: string): string {
  const [year, month] = period.split('-').map(Number);

  return new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
}

/*
 * HR — monthly end-of-service provision (employees NOT enrolled in
 * social security). Each month the provision balance is brought up to
 * the gratuity owed at month end:
 *   posted = gratuity(month end) − provisions posted before
 * Dr end-of-service expense / Cr end-of-service provision, one entry per
 * branch book. A month already run is never run twice.
 */
@Injectable()
export class EosProvisionService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly endOfService: EndOfServiceService,
    private readonly posting: PostingService,
    private readonly mappings: MappingsService,
    private readonly books: BooksService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  async run(
    period: string,
    actorUserId: string,
  ): Promise<EosProvisionRunResult> {
    const today = new Date().toISOString().slice(0, 10);
    const asOf = lastDayOf(period);

    if (asOf.slice(0, 7) > today.slice(0, 7)) {
      throw new UnprocessableEntityException({
        code: 'EOS_PERIOD_IN_FUTURE',
        message: 'The provision cannot be run for a future month.',
      });
    }

    const entryDate = asOf > today ? today : asOf;

    return this.db().transaction(async (trx) => {
      const employees = await trx<EmployeeRow>('hr_employees')
        .withSchema(APP)
        .select('id', 'employee_code', 'branch_id')
        .where('employment_status', 'active')
        .where('social_security_enrolled', false)
        .where('hire_date', '<=', asOf);
      const mother = await this.books.motherBranchId(trx);
      const byBook = new Map<string, Decimal>();
      let processed = 0;
      let skipped = 0;

      for (const employee of employees) {
        const done = await trx('hr_eos_provisions')
          .withSchema(APP)
          .where({ employee_id: employee.id, period })
          .first<{ id: string } | undefined>('id');

        if (done) {
          skipped += 1;
          continue;
        }

        const result = await this.endOfService.calculate(
          employee.id,
          asOf,
          ALL_BRANCHES,
        );
        const required = new Decimal(result.amount);
        const booked = await trx('hr_eos_provisions')
          .withSchema(APP)
          .where({ employee_id: employee.id })
          .sum<{ total: string | null }[]>({ total: 'posted_amount' })
          .first();
        const before = new Decimal(booked?.total ?? 0);
        const posted = required.minus(before);

        await trx('hr_eos_provisions')
          .withSchema(APP)
          .insert({
            employee_id: employee.id,
            period,
            required_amount: required.toFixed(4),
            booked_before: before.toFixed(4),
            posted_amount: posted.toFixed(4),
            created_by: actorUserId,
          });
        processed += 1;

        if (!posted.isZero()) {
          const book = employee.branch_id ?? mother;

          byBook.set(book, (byBook.get(book) ?? new Decimal(0)).plus(posted));
        }
      }

      const entryIds: string[] = [];
      let total = new Decimal(0);

      for (const [book, amount] of byBook) {
        if (amount.isZero()) continue;

        const expense = await this.mappings.resolveAccountId(
          'eos_expense',
          book,
          trx,
        );
        const provision = await this.mappings.resolveAccountId(
          'eos_provision',
          book,
          trx,
        );
        const value = amount.abs().toFixed(4);
        const description = `مخصص نهاية الخدمة ${period}`;
        const lines: PostingLineInput[] = [
          {
            account_id: amount.gt(0) ? expense : provision,
            branch_id: book,
            debit: value,
            description,
          },
          {
            account_id: amount.gt(0) ? provision : expense,
            branch_id: book,
            credit: value,
            description,
          },
        ];
        const entry = await this.posting.postEntry(
          trx,
          {
            entry_date: entryDate,
            entry_type: 'payroll',
            description,
            source_module: 'hr_eos',
            source_event_id: `eos:${period}:${book}`,
            amounts_in: 'branch_currency',
            lines,
          },
          actorUserId,
        );

        entryIds.push(entry.id);
        total = total.plus(amount);
        await trx('hr_eos_provisions')
          .withSchema(APP)
          .where({ period })
          .whereIn(
            'employee_id',
            employees
              .filter((e) => (e.branch_id ?? mother) === book)
              .map((e) => e.id),
          )
          .whereNull('journal_entry_id')
          .update({ journal_entry_id: entry.id });
      }

      return {
        period,
        employees_processed: processed,
        employees_skipped: skipped,
        total_posted: total.toFixed(4),
        journal_entry_ids: entryIds,
      };
    });
  }

  async list(period: string | undefined): Promise<EosProvisionRow[]> {
    const query = this.db()<EosProvisionRow>('hr_eos_provisions')
      .withSchema(APP)
      .select('*')
      .orderBy([
        { column: 'period', order: 'desc' },
        { column: 'created_at', order: 'asc' },
      ]);

    if (period) query.where({ period });

    return query;
  }
}
