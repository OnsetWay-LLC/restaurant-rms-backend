import { Injectable, UnprocessableEntityException } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { FiscalService } from '../fiscal/fiscal.service';

import { JournalEntriesRepository } from './journal-entries.repository';

import type {
  JournalEntry,
  PostEntryInput,
  PostingLineInput,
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
  ) {}

  /*
   * Creates a posted entry directly (automatic entries and reversals).
   * Idempotent on (source_module, source_event_id) — BR-ACC-06.
   */
  async postEntry(
    trx: Knex.Transaction,
    input: PostEntryInput,
    actorUserId: string | null,
    options: { skipAccountChecks?: boolean } = {},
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
    );

    const entry = await this.journalEntriesRepository.insertEntry(trx, {
      entry_number: await this.journalEntriesRepository.nextEntryNumber(trx),
      entry_date: input.entry_date,
      period_id: period.id,
      entry_type: input.entry_type,
      status: 'posted',
      description: input.description ?? null,
      source_module: input.source_module ?? null,
      source_event_id: input.source_event_id ?? null,
      reverses_entry_id: input.reverses_entry_id ?? null,
      total_debit: validated.total,
      total_credit: validated.total,
      created_by: actorUserId,
      posted_at: trx.fn.now(),
      posted_by: actorUserId,
    });

    await this.journalEntriesRepository.insertLines(
      trx,
      entry.id,
      validated.lines,
    );

    return entry;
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

    await this.assertAccounts(trx, lines, options.skipAccountChecks ?? false);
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
      lines: parsed.map(({ line, index, debit, credit }) => ({
        line_no: index + 1,
        account_id: line.account_id,
        branch_id: line.branch_id ?? null,
        debit: debit.toFixed(MAX_DECIMALS),
        credit: credit.toFixed(MAX_DECIMALS),
        description: line.description?.trim() || null,
      })),
    };
  }

  private async assertAccounts(
    trx: Knex.Transaction,
    lines: PostingLineInput[],
    skipStateChecks: boolean,
  ): Promise<void> {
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
