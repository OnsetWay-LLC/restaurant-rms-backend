import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type {
  BankAccountRow,
  Paginated,
  ReconciliationItem,
  ReconciliationSessionRow,
} from '../banking.types';
import {
  APP,
  BankingSupportService,
  assertDate,
} from '../common/bnk-support.service';
import type {
  GenerateReconciliationDto,
  ListReportsQueryDto,
} from '../dto/banking.dto';

const VIEW = 'bnk.reconciliation_report.view';
const GENERATE = 'bnk.reconciliation_report.export';
const APPROVE = 'bnk.reconciliation_report.approve';
const REOPEN = 'bnk.reconciliation_report.reopen';

interface Computed {
  statement_balance: Decimal;
  book_balance: Decimal;
  adjusted_bank: Decimal;
  adjusted_book: Decimal;
  variance: Decimal;
  items: ReconciliationItem[];
  warnings: string[];
}

export interface ReconciliationStatus {
  bank_account_id: string;
  reconciled_through: string | null;
  last_approved_report_id: string | null;
  last_approved_period_end: string | null;
  unmatched_lines: number;
  suggested_matches: number;
}

export interface ReportExport {
  filename: string;
  content_type: string;
  content: string;
}

function money(value: Decimal): string {
  return value.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);
}

function csvCell(value: string | null): string {
  const text = value ?? '';

  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/*
 * FR-BNK-008 + FR-ACC-020 - the reconciliation report and the lock of the
 * reconciled range.
 *
 *   adjusted bank balance = statement balance + book movements not on the
 *                           statement yet (deposits in transit, outstanding
 *                           payments, signed)
 *   adjusted book balance = book balance + statement lines not in the books
 *                           yet (unrecorded bank items, signed)
 *   variance              = adjusted bank - adjusted book  (must be zero)
 *
 * Approving moves bnk_bank_accounts.reconciled_through to the period end:
 * a database trigger then refuses any movement of the bank GL account
 * dated up to that day (BR-ACC-20) until the report is reopened.
 */
@Injectable()
export class ReconciliationService {
  constructor(private readonly support: BankingSupportService) {}

  /* ----------------------------- generate --------------------------- */

  async generate(
    dto: GenerateReconciliationDto,
    user: AuthenticatedUserContext,
  ): Promise<ReconciliationSessionRow> {
    assertDate(dto.period_start, 'period_start');
    assertDate(dto.period_end, 'period_end');

    if (dto.period_end < dto.period_start) {
      throw new UnprocessableEntityException({
        code: 'INVALID_DATE_RANGE',
        message: 'period_end must be on or after period_start.',
      });
    }

    const db = this.support.db();
    const bank = await this.support.findBank(db, dto.bank_account_id);

    await this.support.assertWrite(user, GENERATE, bank.branch_id);

    const id = await db.transaction(async (trx) => {
      await this.support.findBank(trx, bank.id, { forUpdate: true });

      /* an approved report of the same period is shown instead of a new one */
      const approved = await trx('bnk_reconciliation_sessions')
        .withSchema(APP)
        .where({
          bank_account_id: bank.id,
          period_end: dto.period_end,
          status: 'approved',
        })
        .select<{ id: string }[]>('id')
        .first();

      if (approved) return approved.id;

      const computed = await this.compute(trx, bank, dto.period_end);

      await trx('bnk_reconciliation_sessions')
        .withSchema(APP)
        .where({
          bank_account_id: bank.id,
          period_end: dto.period_end,
          status: 'draft',
        })
        .update({ status: 'superseded' });

      const [created] = await trx('bnk_reconciliation_sessions')
        .withSchema(APP)
        .insert({
          report_number: await this.support.nextNumber(
            trx,
            'bnk_recon_number_seq',
            'REC',
          ),
          bank_account_id: bank.id,
          period_start: dto.period_start,
          period_end: dto.period_end,
          ...this.columns(computed),
          generated_by: user.claims.sub,
        })
        .returning<{ id: string }[]>('id');

      await this.support.event(
        trx,
        'bnk_reconciliation_session',
        created.id,
        'reconciliation.generated',
        user.claims.sub,
        {
          variance: money(computed.variance),
        },
      );

      return created.id;
    });

    return this.require(db, id);
  }

  /* ------------------------------ approve --------------------------- */

  async approve(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<ReconciliationSessionRow> {
    const db = this.support.db();

    await db.transaction(async (trx) => {
      const session = await this.lock(trx, id);
      const bank = await this.support.findBank(trx, session.bank_account_id, {
        forUpdate: true,
      });

      await this.support.assertWrite(user, APPROVE, bank.branch_id);

      if (session.status === 'approved') return;

      if (session.status !== 'draft') {
        throw new ConflictException({
          code: 'BNK_REPORT_NOT_DRAFT',
          message: `The report is ${session.status}. Generate a new one.`,
        });
      }

      if (session.period_end > (await this.support.today(trx))) {
        throw new UnprocessableEntityException({
          code: 'BNK_PERIOD_NOT_ENDED',
          message: 'The reconciliation period has not ended yet.',
        });
      }

      /* the statement or the books may have changed since it was generated */
      const computed = await this.compute(trx, bank, session.period_end);

      if (!computed.variance.isZero()) {
        throw new UnprocessableEntityException({
          code: 'BNK_RECON_VARIANCE',
          message:
            'The reconciliation difference must be zero before approval.',
          variance_amount: money(computed.variance),
          items: computed.items,
        });
      }

      await trx('bnk_reconciliation_sessions')
        .withSchema(APP)
        .where({ id })
        .update({
          ...this.columns(computed),
          status: 'approved',
          approved_by: user.claims.sub,
          approved_at: trx.fn.now(),
        });

      const current = bank.reconciled_through
        ? String(bank.reconciled_through).slice(0, 10)
        : null;

      if (!current || session.period_end > current) {
        await trx('bnk_bank_accounts')
          .withSchema(APP)
          .where({ id: bank.id })
          .update({
            reconciled_through: session.period_end,
            updated_at: trx.fn.now(),
          });
      }

      await this.support.event(
        trx,
        'bnk_reconciliation_session',
        id,
        'reconciliation.approved',
        user.claims.sub,
        {
          reconciled_through: session.period_end,
        },
      );
    });

    return this.require(db, id);
  }

  /* ------------------------------ reopen ---------------------------- */

  async reopen(
    id: string,
    reason: string,
    user: AuthenticatedUserContext,
  ): Promise<ReconciliationSessionRow> {
    const db = this.support.db();

    await db.transaction(async (trx) => {
      const session = await this.lock(trx, id);
      const bank = await this.support.findBank(trx, session.bank_account_id, {
        forUpdate: true,
      });

      await this.support.assertWrite(user, REOPEN, bank.branch_id);

      if (session.status === 'reopened') return;

      if (session.status !== 'approved') {
        throw new ConflictException({
          code: 'BNK_REPORT_NOT_APPROVED',
          message: 'Only an approved report can be reopened.',
        });
      }

      const later = await trx('bnk_reconciliation_sessions')
        .withSchema(APP)
        .where({ bank_account_id: bank.id, status: 'approved' })
        .andWhere('period_end', '>', session.period_end)
        .select<{ id: string; report_number: string }[]>('id', 'report_number')
        .first();

      if (later) {
        throw new ConflictException({
          code: 'BNK_REOPEN_LATER_FIRST',
          message: `Reopen the later report ${later.report_number} first.`,
          later_report_id: later.id,
        });
      }

      await trx('bnk_reconciliation_sessions')
        .withSchema(APP)
        .where({ id })
        .update({
          status: 'reopened',
          reopened_by: user.claims.sub,
          reopened_at: trx.fn.now(),
          reopen_reason: reason,
        });

      const previous = await trx('bnk_reconciliation_sessions')
        .withSchema(APP)
        .where({ bank_account_id: bank.id, status: 'approved' })
        .max<{ max: string | null }[]>({ max: 'period_end' });

      await trx('bnk_bank_accounts')
        .withSchema(APP)
        .where({ id: bank.id })
        .update({
          reconciled_through: previous[0]?.max ?? null,
          updated_at: trx.fn.now(),
        });
      await this.support.event(
        trx,
        'bnk_reconciliation_session',
        id,
        'reconciliation.reopened',
        user.claims.sub,
        { reason },
      );
    });

    return this.require(db, id);
  }

  /* ------------------------------- reads ---------------------------- */

  async get(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<ReconciliationSessionRow> {
    const session = await this.require(this.support.db(), id);
    const bank = await this.support.findBank(
      this.support.db(),
      session.bank_account_id,
    );

    await this.support.assertRead(user, VIEW, bank.branch_id);

    return session;
  }

  async list(
    query: ListReportsQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<Paginated<ReconciliationSessionRow>> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const readable = await this.support.readableBooks(user, VIEW);
    const base = this.support
      .db()('bnk_reconciliation_sessions as r')
      .withSchema(APP)
      .join('bnk_bank_accounts as b', 'b.id', 'r.bank_account_id')
      .whereIn('b.branch_id', readable);

    if (query.bank_account_id)
      base.andWhere('r.bank_account_id', query.bank_account_id);
    if (query.status) base.andWhere('r.status', query.status);

    const [{ count }] = await base
      .clone()
      .count<{ count: string }[]>('r.id as count');
    const items = await base
      .clone()
      .select<ReconciliationSessionRow[]>('r.*')
      .orderBy('r.period_end', 'desc')
      .orderBy('r.generated_at', 'desc')
      .limit(limit)
      .offset((page - 1) * limit);

    return { items, total: Number(count), page, limit };
  }

  async status(
    bankAccountId: string,
    user: AuthenticatedUserContext,
  ): Promise<ReconciliationStatus> {
    const db = this.support.db();
    const bank = await this.support.findBank(db, bankAccountId);

    await this.support.assertRead(user, VIEW, bank.branch_id);

    const last = await db('bnk_reconciliation_sessions')
      .withSchema(APP)
      .where({ bank_account_id: bank.id, status: 'approved' })
      .orderBy('period_end', 'desc')
      .select<{ id: string; period_end: string }[]>('id', 'period_end')
      .first();
    const counts = await db.raw<{
      rows: { unmatched: string; suggested: string }[];
    }>(
      `SELECT count(*) FILTER (WHERE l.match_status = 'unmatched')::text AS unmatched,
              count(*) FILTER (WHERE l.match_status = 'partially_matched')::text AS suggested
         FROM ${APP}.bnk_statement_lines l
         JOIN ${APP}.bnk_statement_imports i ON i.id = l.import_id
        WHERE l.bank_account_id = ? AND i.voided_at IS NULL`,
      [bank.id],
    );

    return {
      bank_account_id: bank.id,
      reconciled_through: bank.reconciled_through
        ? String(bank.reconciled_through).slice(0, 10)
        : null,
      last_approved_report_id: last?.id ?? null,
      last_approved_period_end: last?.period_end ?? null,
      unmatched_lines: Number(counts.rows[0]?.unmatched ?? 0),
      suggested_matches: Number(counts.rows[0]?.suggested ?? 0),
    };
  }

  /* CSV export; a draft carries a "not approved" watermark line */
  async export(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<ReportExport> {
    const session = await this.get(id, user);
    const rows: string[] = [];

    if (session.status !== 'approved') {
      rows.push('DRAFT - NOT APPROVED');
    }

    rows.push(`Report,${csvCell(session.report_number)}`);
    rows.push(`Period,${session.period_start},${session.period_end}`);
    rows.push(`Status,${session.status}`);
    rows.push(
      `Approved at,${session.approved_at ? new Date(session.approved_at).toISOString() : ''}`,
    );
    rows.push(`Statement ending balance,${session.statement_ending_balance}`);
    rows.push(`Book ending balance,${session.book_ending_balance}`);
    rows.push(`Adjusted bank balance,${session.adjusted_bank_balance}`);
    rows.push(`Adjusted book balance,${session.adjusted_book_balance}`);
    rows.push(`Variance,${session.variance_amount}`);
    rows.push('');
    rows.push('Kind,Date,Amount,Reference,Description');

    for (const item of session.items.items) {
      rows.push(
        [
          item.kind,
          item.date,
          item.amount,
          csvCell(item.ref),
          csvCell(item.description),
        ].join(','),
      );
    }

    return {
      filename: `${session.report_number}.csv`,
      content_type: 'text/csv; charset=utf-8',
      content: `${rows.join('\r\n')}\r\n`,
    };
  }

  /* ----------------------------- compute ---------------------------- */

  private async compute(
    db: Knex | Knex.Transaction,
    bank: BankAccountRow,
    periodEnd: string,
  ): Promise<Computed> {
    const warnings: string[] = [];
    const imports = await db('bnk_statement_imports')
      .withSchema(APP)
      .where({ bank_account_id: bank.id })
      .whereNull('voided_at')
      .orderBy('period_start')
      .select<
        {
          id: string;
          period_start: string;
          period_end: string;
          opening_balance: string | null;
        }[]
      >('id', 'period_start', 'period_end', 'opening_balance');

    if (imports.length === 0) {
      throw new UnprocessableEntityException({
        code: 'BNK_NO_STATEMENT',
        message: 'Import the bank statement before the reconciliation.',
      });
    }

    const coverageStart = imports[0].period_start;

    if (periodEnd < coverageStart) {
      throw new UnprocessableEntityException({
        code: 'BNK_NO_STATEMENT',
        message: `The imported statements start on ${coverageStart}, after the period end.`,
      });
    }

    if (imports[imports.length - 1].period_end < periodEnd) {
      warnings.push(
        `The last imported statement ends on ${imports[imports.length - 1].period_end}, before the period end.`,
      );
    }

    const last = await db.raw<{ rows: { running_balance: string | null }[] }>(
      `SELECT l.running_balance::text AS running_balance
         FROM ${APP}.bnk_statement_lines l
         JOIN ${APP}.bnk_statement_imports i ON i.id = l.import_id
        WHERE l.bank_account_id = ? AND i.voided_at IS NULL AND l.txn_date <= ?
        ORDER BY l.txn_date DESC, i.period_start DESC, l.line_no DESC
        LIMIT 1`,
      [bank.id, periodEnd],
    );
    const lastBalance = last.rows[0]?.running_balance ?? null;
    let statementBalance: Decimal;

    if (lastBalance !== null) {
      statementBalance = new Decimal(lastBalance);
    } else {
      const sum = await db.raw<{ rows: { total: string }[] }>(
        `SELECT COALESCE(SUM(l.amount), 0)::text AS total
           FROM ${APP}.bnk_statement_lines l
           JOIN ${APP}.bnk_statement_imports i ON i.id = l.import_id
          WHERE l.bank_account_id = ? AND i.voided_at IS NULL AND l.txn_date <= ?`,
        [bank.id, periodEnd],
      );

      if (imports[0].opening_balance === null) {
        warnings.push(
          'The first statement has no opening balance; 0 was assumed.',
        );
      }

      statementBalance = new Decimal(imports[0].opening_balance ?? 0).plus(
        sum.rows[0].total,
      );
    }

    const bookBalance = await this.support.glBalance(
      db,
      bank.gl_account_id,
      periodEnd,
    );
    const items: ReconciliationItem[] = [];

    /* book movements not yet seen on the bank statement at period end */
    const book = await db.raw<{
      rows: {
        id: string;
        entry_date: string;
        amount: string;
        entry_number: string;
        description: string | null;
      }[];
    }>(
      `SELECT l.id, e.entry_date::text AS entry_date, (l.debit - l.credit)::text AS amount,
              e.entry_number, COALESCE(l.description, e.description) AS description
         FROM ${APP}.acc_journal_lines l
         JOIN ${APP}.acc_journal_entries e ON e.id = l.entry_id
        WHERE l.account_id = ? AND e.status = 'posted' AND e.reverses_entry_id IS NULL
          AND e.entry_date <= ? AND e.entry_date >= ?
          AND NOT EXISTS (
            SELECT 1 FROM ${APP}.bnk_reconciliation_matches m
              JOIN ${APP}.bnk_statement_lines s ON s.id = m.statement_line_id
             WHERE m.journal_line_id = l.id AND m.status = 'confirmed' AND s.txn_date <= ?)
        ORDER BY e.entry_date, e.entry_number, l.line_no`,
      [bank.gl_account_id, periodEnd, coverageStart, periodEnd],
    );
    let bookUnmatched = new Decimal(0);

    for (const row of book.rows) {
      const amount = new Decimal(row.amount);

      bookUnmatched = bookUnmatched.plus(amount);
      items.push({
        kind: amount.gt(0) ? 'deposit_in_transit' : 'outstanding_payment',
        date: row.entry_date,
        amount: money(amount),
        ref: row.entry_number,
        description: row.description,
        journal_line_id: row.id,
      });
    }

    /* statement lines the books do not have at period end */
    const stmt = await db.raw<{
      rows: {
        id: string;
        txn_date: string;
        amount: string;
        reference: string | null;
        description: string | null;
      }[];
    }>(
      `SELECT s.id, s.txn_date::text AS txn_date, s.amount::text AS amount, s.reference, s.description
         FROM ${APP}.bnk_statement_lines s
         JOIN ${APP}.bnk_statement_imports i ON i.id = s.import_id
        WHERE s.bank_account_id = ? AND i.voided_at IS NULL AND s.txn_date <= ?
          AND NOT EXISTS (
            SELECT 1 FROM ${APP}.bnk_reconciliation_matches m
              JOIN ${APP}.acc_journal_lines l ON l.id = m.journal_line_id
              JOIN ${APP}.acc_journal_entries e ON e.id = l.entry_id
             WHERE m.statement_line_id = s.id AND m.status = 'confirmed' AND e.entry_date <= ?)
        ORDER BY s.txn_date, s.line_no`,
      [bank.id, periodEnd, periodEnd],
    );
    let stmtUnmatched = new Decimal(0);

    for (const row of stmt.rows) {
      const amount = new Decimal(row.amount);

      stmtUnmatched = stmtUnmatched.plus(amount);
      items.push({
        kind: 'unrecorded_bank_item',
        date: row.txn_date,
        amount: money(amount),
        ref: row.reference,
        description: row.description,
        statement_line_id: row.id,
      });
    }

    const adjustedBank = statementBalance.plus(bookUnmatched);
    const adjustedBook = bookBalance.plus(stmtUnmatched);

    return {
      statement_balance: statementBalance,
      book_balance: bookBalance,
      adjusted_bank: adjustedBank,
      adjusted_book: adjustedBook,
      variance: adjustedBank.minus(adjustedBook),
      items,
      warnings,
    };
  }

  private columns(computed: Computed): Record<string, unknown> {
    return {
      statement_ending_balance: money(computed.statement_balance),
      book_ending_balance: money(computed.book_balance),
      adjusted_bank_balance: money(computed.adjusted_bank),
      adjusted_book_balance: money(computed.adjusted_book),
      variance_amount: money(computed.variance),
      items: JSON.stringify({
        items: computed.items,
        warnings: computed.warnings,
      }),
    };
  }

  private async require(
    db: Knex | Knex.Transaction,
    id: string,
  ): Promise<ReconciliationSessionRow> {
    const row = await db('bnk_reconciliation_sessions')
      .withSchema(APP)
      .where({ id })
      .select<ReconciliationSessionRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'BNK_REPORT_NOT_FOUND',
        message: 'Reconciliation report was not found.',
      });
    }

    return row;
  }

  private async lock(
    trx: Knex.Transaction,
    id: string,
  ): Promise<ReconciliationSessionRow> {
    const row = await trx('bnk_reconciliation_sessions')
      .withSchema(APP)
      .where({ id })
      .forUpdate()
      .select<ReconciliationSessionRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'BNK_REPORT_NOT_FOUND',
        message: 'Reconciliation report was not found.',
      });
    }

    return row;
  }
}
