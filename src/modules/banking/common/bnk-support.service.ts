import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { DatabaseService } from '../../../database/database.service';
import { BookAccessService } from '../../accounting/books/book-access.service';
import { BooksService } from '../../accounting/books/books.service';
import { FiscalService } from '../../accounting/fiscal/fiscal.service';
import { isValidDate } from '../../accounting/fiscal/fiscal-calendar';
import type { BankAccountRow } from '../banking.types';

export const APP = 'app';

type Db = Knex | Knex.Transaction;

export interface AccountLite {
  id: string;
  code: string;
  name: string;
  book_branch_id: string;
  account_type: string;
  is_postable: boolean;
  is_active: boolean;
}

/* the money operations need a client-generated key (8-100 characters) */
export function requireKey(key: string | undefined): string {
  if (!key || key.length < 8 || key.length > 100) {
    throw new BadRequestException({
      code: 'IDEMPOTENCY_KEY_INVALID',
      message: 'The Idempotency-Key header (8 to 100 characters) is required.',
    });
  }

  return key;
}

export function assertDate(value: string, field: string): void {
  if (!isValidDate(value)) {
    throw new UnprocessableEntityException({
      code: 'INVALID_DATE',
      message: `${field} must be a real date in YYYY-MM-DD format.`,
    });
  }
}

export function positive(value: string, code: string): Decimal {
  let amount: Decimal;

  try {
    amount = new Decimal(value);
  } catch {
    throw new UnprocessableEntityException({
      code,
      message: 'The amount is not a number.',
    });
  }

  if (!amount.isFinite() || !amount.gt(0) || amount.decimalPlaces() > 4) {
    throw new UnprocessableEntityException({
      code,
      message:
        'The amount must be greater than zero (at most 4 decimal places).',
    });
  }

  return amount;
}

export function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: string }).code === '23505'
  );
}

/*
 * BNK / CHQ - shared helpers: book (branch) access of the bank account,
 * account checks, the audit trail (bnk_events) and the period guard.
 */
@Injectable()
export class BankingSupportService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly access: BookAccessService,
    private readonly books: BooksService,
    private readonly fiscal: FiscalService,
  ) {}

  db(): Knex {
    return this.databaseService.getConnection();
  }

  today(trx?: Knex.Transaction): Promise<string> {
    return this.fiscal.today(trx);
  }

  async assertRead(
    user: AuthenticatedUserContext,
    code: string,
    bookId: string,
  ): Promise<void> {
    await this.access.assertRead(user, code, bookId);
  }

  async assertWrite(
    user: AuthenticatedUserContext,
    code: string,
    bookId: string,
  ): Promise<void> {
    this.access.assertWrite(
      user,
      code,
      bookId,
      await this.books.motherBranchIdOrNull(),
    );
  }

  /* the books (bank account branches) the user may read with this permission */
  async readableBooks(
    user: AuthenticatedUserContext,
    code: string,
  ): Promise<string[]> {
    const rows = await this.db()('bnk_bank_accounts')
      .withSchema(APP)
      .distinct<{ branch_id: string }[]>('branch_id');
    const mother = await this.books.motherBranchIdOrNull();

    return rows
      .map((row) => row.branch_id)
      .filter((id) => this.access.canRead(user, code, id, id === mother));
  }

  async findBank(
    db: Db,
    id: string,
    options: { forUpdate?: boolean } = {},
  ): Promise<BankAccountRow> {
    let query = db('bnk_bank_accounts').withSchema(APP).where({ id });

    if (options.forUpdate) query = query.forUpdate();

    const row = await query.select<BankAccountRow[]>('*').first();

    if (!row) {
      throw new NotFoundException({
        code: 'BNK_BANK_ACCOUNT_NOT_FOUND',
        message: 'Bank account was not found.',
      });
    }

    return row;
  }

  assertBankActive(bank: BankAccountRow): void {
    if (!bank.is_active) {
      throw new ConflictException({
        code: 'BNK_BANK_ACCOUNT_INACTIVE',
        message: 'The bank account is closed.',
      });
    }
  }

  async findAccount(db: Db, id: string): Promise<AccountLite | undefined> {
    return db('acc_accounts')
      .withSchema(APP)
      .where({ id })
      .select<AccountLite[]>(
        'id',
        'code',
        'name',
        'book_branch_id',
        'account_type',
        'is_postable',
        'is_active',
      )
      .first();
  }

  /*
   * An active postable account; optionally of given types and of a given
   * book (a «other» type account is accepted anywhere).
   */
  async requireAccount(
    db: Db,
    id: string,
    options: { types?: string[]; bookId?: string; label: string },
  ): Promise<AccountLite> {
    const account = await this.findAccount(db, id);

    if (!account || !account.is_active || !account.is_postable) {
      throw new UnprocessableEntityException({
        code: 'BNK_ACCOUNT_NOT_POSTABLE',
        message: `${options.label} must be an active postable account.`,
        account_id: id,
      });
    }

    if (options.bookId && account.book_branch_id !== options.bookId) {
      throw new UnprocessableEntityException({
        code: 'BNK_ACCOUNT_OTHER_BOOK',
        message: `${options.label} must belong to the same book as the bank account.`,
        account_id: id,
      });
    }

    if (
      options.types &&
      account.account_type !== 'other' &&
      !options.types.includes(account.account_type)
    ) {
      throw new UnprocessableEntityException({
        code: 'BNK_ACCOUNT_TYPE_MISMATCH',
        message: `${options.label} must be an account of type: ${options.types.join(' / ')}.`,
        account_id: id,
        account_type: account.account_type,
      });
    }

    return account;
  }

  /*
   * BR-BNK-11 - no operation dated in a closed period (checked when it is
   * created and again when it is approved). Shares the posting guard.
   */
  async assertPeriodOpen(
    trx: Knex.Transaction,
    date: string,
    bookIds: string[],
  ): Promise<void> {
    await this.fiscal.assertDatePostable(trx, date, { bookIds });
  }

  /* FR-ACC-020 - dates up to reconciled_through are locked */
  assertNotReconciled(bank: BankAccountRow, date: string): void {
    if (
      bank.reconciled_through &&
      date <= String(bank.reconciled_through).slice(0, 10)
    ) {
      throw new ConflictException({
        code: 'BNK_RECONCILED_RANGE_LOCKED',
        message: `The bank account is reconciled up to ${String(bank.reconciled_through).slice(0, 10)}. Reopen the reconciliation first.`,
        reconciled_through: String(bank.reconciled_through).slice(0, 10),
      });
    }
  }

  async event(
    db: Db,
    entityType: string,
    entityId: string,
    action: string,
    actorUserId: string | null,
    details: Record<string, unknown> = {},
  ): Promise<void> {
    await db('bnk_events')
      .withSchema(APP)
      .insert({
        entity_type: entityType,
        entity_id: entityId,
        action,
        actor_user_id: actorUserId,
        details: JSON.stringify(details),
      });
  }

  async nextNumber(
    trx: Knex.Transaction,
    sequence: string,
    prefix: string,
  ): Promise<string> {
    const result = await trx.raw<{ rows: { n: string }[] }>(
      `SELECT nextval('${APP}.${sequence}')::text AS n`,
    );

    return `${prefix}-${result.rows[0].n.padStart(6, '0')}`;
  }

  /* GL balance (debit - credit) of an account up to a date, posted entries */
  async glBalance(db: Db, accountId: string, upTo?: string): Promise<Decimal> {
    const bindings: Knex.RawBinding[] = [accountId];
    let dateClause = '';

    if (upTo) {
      dateClause = 'AND e.entry_date <= ?';
      bindings.push(upTo);
    }

    const result = await db.raw<{ rows: { balance: string | null }[] }>(
      `SELECT COALESCE(SUM(l.debit - l.credit), 0)::text AS balance
         FROM ${APP}.acc_journal_lines l
         JOIN ${APP}.acc_journal_entries e ON e.id = l.entry_id
        WHERE l.account_id = ? AND e.status IN ('posted', 'reversed') ${dateClause}`,
      bindings,
    );

    return new Decimal(result.rows[0]?.balance ?? 0);
  }
}
