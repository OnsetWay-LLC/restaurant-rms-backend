import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';

import type { IncomeTaxResult } from './income-tax-calc';
import type {
  IncomeTaxReturnRow,
  IncomeTaxSettings,
  IncomeTaxStatus,
} from './income-tax.types';

const S = 'app';
const RETURNS = 'acc_income_tax_returns';
const SETTINGS = 'acc_income_tax_settings';

/* the date columns as text (a pg date would arrive as a Date at midnight) */
const RETURN_COLUMNS = `
  id, book_branch_id, period_from::text AS period_from, period_to::text AS period_to,
  status, accounting_profit, adjustments, additions_total, deductions_total,
  taxable_before_losses, loss_carried_forward, loss_used, taxable_profit,
  loss_for_year, loss_to_carry, income_tax_rate, income_tax,
  national_contribution_rate, national_contribution, total_tax,
  advance_payments, net_payable, net_payable AS net_due, notes, journal_entry_id, reversal_entry_id,
  created_by, created_at, approved_by, approved_at, voided_by, voided_at,
  void_reason`;

export interface ReturnFigures {
  accounting_profit: string;
  adjustments: unknown;
  additions_total: string;
  deductions_total: string;
  taxable_before_losses: string;
  loss_carried_forward: string;
  loss_used: string;
  taxable_profit: string;
  loss_for_year: string;
  loss_to_carry: string;
  income_tax_rate: string;
  income_tax: string;
  national_contribution_rate: string;
  national_contribution: string;
  total_tax: string;
  advance_payments: string;
  net_payable: string;
}

export function figuresOf(
  result: IncomeTaxResult,
  adjustments: unknown,
): ReturnFigures {
  return {
    accounting_profit: result.accounting_profit,
    adjustments: JSON.stringify(adjustments),
    additions_total: result.additions_total,
    deductions_total: result.deductions_total,
    taxable_before_losses: result.taxable_before_losses,
    loss_carried_forward: result.loss_carried_forward,
    loss_used: result.loss_used,
    taxable_profit: result.taxable_profit,
    loss_for_year: result.loss_for_year,
    loss_to_carry: result.loss_to_carry,
    income_tax_rate: result.income_tax_rate,
    income_tax: result.income_tax,
    national_contribution_rate: result.national_contribution_rate,
    national_contribution: result.national_contribution,
    total_tax: result.total_tax,
    advance_payments: result.advance_payments,
    net_payable: result.net_payable,
  };
}

@Injectable()
export class IncomeTaxRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  private get knex(): Knex {
    return this.databaseService.getConnection();
  }

  transaction<T>(handler: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
    return this.knex.transaction(handler);
  }

  /* ------------------------------ settings ------------------------ */

  async findSettings(bookId: string): Promise<IncomeTaxSettings | null> {
    const row = await this.knex<IncomeTaxSettings>(SETTINGS)
      .withSchema(S)
      .where({ book_branch_id: bookId })
      .first();

    return row ?? null;
  }

  async saveSettings(
    bookId: string,
    rate: string,
    contribution: string | null,
    actorUserId: string,
  ): Promise<void> {
    await this.knex(SETTINGS)
      .withSchema(S)
      .insert({
        book_branch_id: bookId,
        income_tax_rate: rate,
        national_contribution_rate: contribution,
        updated_by: actorUserId,
        updated_at: this.knex.fn.now(),
      })
      .onConflict('book_branch_id')
      .merge();
  }

  /* ------------------------------ returns ------------------------- */

  async findById(
    id: string,
    trx?: Knex.Transaction,
  ): Promise<IncomeTaxReturnRow | null> {
    const result = await (trx ?? this.knex).raw<{
      rows: IncomeTaxReturnRow[];
    }>(`SELECT ${RETURN_COLUMNS} FROM ${S}.${RETURNS} WHERE id = ?`, [id]);

    return result.rows[0] ?? null;
  }

  async lockById(
    id: string,
    trx: Knex.Transaction,
  ): Promise<IncomeTaxReturnRow | null> {
    const result = await trx.raw<{ rows: IncomeTaxReturnRow[] }>(
      `SELECT ${RETURN_COLUMNS} FROM ${S}.${RETURNS} WHERE id = ? FOR UPDATE`,
      [id],
    );

    return result.rows[0] ?? null;
  }

  async list(bookId: string): Promise<IncomeTaxReturnRow[]> {
    const result = await this.knex.raw<{ rows: IncomeTaxReturnRow[] }>(
      `SELECT ${RETURN_COLUMNS} FROM ${S}.${RETURNS}
        WHERE book_branch_id = ? ORDER BY period_to DESC, created_at DESC`,
      [bookId],
    );

    return result.rows;
  }

  /* live (not voided) returns of the book that share a day with the range */
  async findOverlapping(
    bookId: string,
    from: string,
    to: string,
    trx: Knex.Transaction,
  ): Promise<IncomeTaxReturnRow[]> {
    const result = await trx.raw<{ rows: IncomeTaxReturnRow[] }>(
      `SELECT ${RETURN_COLUMNS} FROM ${S}.${RETURNS}
        WHERE book_branch_id = ? AND status <> 'voided'
          AND period_from <= ?::date AND period_to >= ?::date`,
      [bookId, to, from],
    );

    return result.rows;
  }

  async insertDraft(
    trx: Knex.Transaction,
    values: {
      book_branch_id: string;
      period_from: string;
      period_to: string;
      notes: string | null;
      created_by: string;
    },
    figures: ReturnFigures,
  ): Promise<string> {
    const inserted = await trx(RETURNS)
      .withSchema(S)
      .insert({ ...values, ...figures, status: 'draft' })
      .returning('id');

    return (inserted[0] as { id: string }).id;
  }

  async updateFigures(
    trx: Knex.Transaction,
    id: string,
    figures: ReturnFigures,
    notes: string | null,
  ): Promise<void> {
    await trx(RETURNS)
      .withSchema(S)
      .where({ id })
      .update({ ...figures, notes });
  }

  async markApproved(
    trx: Knex.Transaction,
    id: string,
    journalEntryId: string | null,
    actorUserId: string,
  ): Promise<void> {
    await trx(RETURNS)
      .withSchema(S)
      .where({ id })
      .update({
        status: 'approved' satisfies IncomeTaxStatus,
        journal_entry_id: journalEntryId,
        approved_by: actorUserId,
        approved_at: trx.fn.now(),
      });
  }

  async markVoided(
    id: string,
    reversalEntryId: string | null,
    reason: string,
    actorUserId: string,
  ): Promise<void> {
    await this.knex(RETURNS)
      .withSchema(S)
      .where({ id })
      .update({
        status: 'voided' satisfies IncomeTaxStatus,
        reversal_entry_id: reversalEntryId,
        void_reason: reason,
        voided_by: actorUserId,
        voided_at: this.knex.fn.now(),
      });
  }
}
