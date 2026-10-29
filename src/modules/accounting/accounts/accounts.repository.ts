import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { isForeignKeyViolation } from '../../../common/database/hard-delete';
import { DatabaseService } from '../../../database/database.service';

import type {
  Account,
  AccountBalanceRow,
  AccountCodeRow,
  AccountCountRow,
  AccountListFilters,
  CreateAccountRecord,
  UpdateAccountRecord,
} from './accounts.types';

const APP_SCHEMA = 'app';
const TABLE_NAME = 'acc_accounts';

@Injectable()
export class AccountsRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  get knex(): Knex {
    return this.databaseService.getConnection();
  }

  transaction<T>(handler: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
    return this.databaseService.getConnection().transaction(handler);
  }

  findAll(filters: AccountListFilters, trx?: Knex): Promise<Account[]> {
    const query = (trx ?? this.knex)<Account>(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .select('*');

    if (filters.book_branch_ids) {
      query.whereIn('book_branch_id', filters.book_branch_ids);
    }

    if (filters.search) {
      const pattern = `%${filters.search.replace(/[\\%_]/g, '\\$&')}%`;

      query.where((builder) => {
        builder
          .whereRaw('code ILIKE ?', [pattern])
          .orWhereRaw('name ILIKE ?', [pattern]);
      });
    }

    if (filters.account_type) {
      query.where('account_type', filters.account_type);
    }

    if (filters.is_active !== undefined) {
      query.where('is_active', filters.is_active);
    }

    if (filters.is_postable !== undefined) {
      query.where('is_postable', filters.is_postable);
    }

    if (filters.level !== undefined) {
      query.where('level', filters.level);
    }

    return query.orderBy('book_branch_id').orderBy('code', 'asc');
  }

  findById(id: string, trx?: Knex): Promise<Account | undefined> {
    return (trx ?? this.knex)<Account>(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({ id })
      .first();
  }

  findByIds(ids: string[], trx?: Knex): Promise<Account[]> {
    if (ids.length === 0) return Promise.resolve([]);

    return (trx ?? this.knex)<Account>(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .whereIn('id', ids);
  }

  /*
   * Serializes code generation under the same parent (FR-ACC-002).
   */
  lockById(trx: Knex.Transaction, id: string): Promise<Account | undefined> {
    return trx<Account>(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({ id })
      .forUpdate()
      .first();
  }

  findByCode(
    bookBranchId: string,
    code: string,
    trx?: Knex,
  ): Promise<Account | undefined> {
    return (trx ?? this.knex)<Account>(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({ book_branch_id: bookBranchId, code })
      .first();
  }

  findByCodes(
    bookBranchId: string,
    codes: string[],
    trx?: Knex,
  ): Promise<Account[]> {
    if (codes.length === 0) return Promise.resolve([]);

    return (trx ?? this.knex)<Account>(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({ book_branch_id: bookBranchId })
      .whereIn('code', codes);
  }

  /*
   * The type node (levels 1–3) of a template code in a book.
   */
  findTypeNode(
    bookBranchId: string,
    typeCode: string,
    trx?: Knex,
  ): Promise<Account | undefined> {
    return (trx ?? this.knex)<Account>(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({ book_branch_id: bookBranchId, type_code: typeCode })
      .where('level', '<', 4)
      .first();
  }

  findCounterpart(
    motherBranchId: string,
    branchId: string,
    trx?: Knex,
  ): Promise<Account | undefined> {
    return (trx ?? this.knex)<Account>(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({
        book_branch_id: motherBranchId,
        counterpart_branch_id: branchId,
      })
      .first();
  }

  findChildCodes(parentId: string, trx?: Knex): Promise<AccountCodeRow[]> {
    return (trx ?? this.knex)<Account>(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .select<AccountCodeRow[]>('id', 'code')
      .where({ parent_account_id: parentId });
  }

  async countByBook(bookBranchId: string, trx?: Knex): Promise<number> {
    const rows = await (trx ?? this.knex)(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({ book_branch_id: bookBranchId })
      .count<AccountCountRow[]>('* as count');

    return Number(rows[0]?.count ?? 0);
  }

  async insertMapping(
    trx: Knex.Transaction,
    bookBranchId: string,
    mappingKey: string,
    accountId: string,
    actorUserId: string | null,
  ): Promise<void> {
    await trx('acc_account_mappings')
      .withSchema(APP_SCHEMA)
      .insert({
        book_branch_id: bookBranchId,
        mapping_key: mappingKey,
        account_id: accountId,
        updated_by: actorUserId,
      })
      .onConflict(['book_branch_id', 'mapping_key'])
      .merge({ account_id: accountId, updated_by: actorUserId });
  }

  async countActiveChildren(parentId: string): Promise<number> {
    const rows = await this.knex(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({ parent_account_id: parentId, is_active: true })
      .count<AccountCountRow[]>('* as count');

    return Number(rows[0]?.count ?? 0);
  }

  async countJournalLines(accountId: string, trx?: Knex): Promise<number> {
    const rows = await (trx ?? this.knex)('acc_journal_lines')
      .withSchema(APP_SCHEMA)
      .where({ account_id: accountId })
      .count<AccountCountRow[]>('* as count');

    return Number(rows[0]?.count ?? 0);
  }

  async countMappings(accountId: string): Promise<number> {
    const rows = await this.knex('acc_account_mappings')
      .withSchema(APP_SCHEMA)
      .where({ account_id: accountId })
      .count<AccountCountRow[]>('* as count');

    return Number(rows[0]?.count ?? 0);
  }

  async insert(trx: Knex, data: CreateAccountRecord): Promise<Account> {
    const [row] = await trx(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .insert(data)
      .returning<Account[]>('*');

    if (!row) {
      throw new Error('Failed to create account.');
    }

    return row;
  }

  /*
   * false = the account is still referenced (supplier, delivery company,
   * advance…): nothing is deleted.
   */
  async tryDelete(trx: Knex.Transaction, ids: string[]): Promise<boolean> {
    try {
      await trx.transaction(async (savepoint) => {
        await savepoint(TABLE_NAME)
          .withSchema(APP_SCHEMA)
          .whereIn('id', ids)
          .del();
      });

      return true;
    } catch (error) {
      if (isForeignKeyViolation(error)) {
        return false;
      }

      throw error;
    }
  }

  async update(
    id: string,
    data: UpdateAccountRecord,
    actorUserId: string,
    trx?: Knex,
  ): Promise<Account | undefined> {
    const knex = trx ?? this.knex;

    const [row] = await knex(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({ id })
      .update({
        ...data,
        updated_at: knex.fn.now(),
        updated_by: actorUserId,
      })
      .returning<Account[]>('*');

    return row;
  }

  /*
   * Linked copies: the same change on the copied account of every
   * linked branch book.
   */
  async updateCopies(
    trx: Knex,
    bookBranchIds: string[],
    code: string,
    data: UpdateAccountRecord,
    actorUserId: string,
  ): Promise<void> {
    if (bookBranchIds.length === 0) return;

    await trx(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .whereIn('book_branch_id', bookBranchIds)
      .where({ code, from_mother: true })
      .update({ ...data, updated_at: trx.fn.now(), updated_by: actorUserId });
  }

  /*
   * Posted totals per postable account (up to `to`).
   */
  async balances(
    bookBranchIds: string[],
    to: string,
  ): Promise<AccountBalanceRow[]> {
    if (bookBranchIds.length === 0) return [];

    const result = await this.knex.raw<{ rows: AccountBalanceRow[] }>(
      `SELECT l.account_id,
              COALESCE(SUM(l.debit), 0)::text  AS debit,
              COALESCE(SUM(l.credit), 0)::text AS credit
         FROM ${APP_SCHEMA}.acc_journal_lines l
         JOIN ${APP_SCHEMA}.acc_journal_entries e ON e.id = l.entry_id
        WHERE e.status IN ('posted', 'reversed')
          AND e.book_branch_id = ANY (?::uuid[])
          AND e.entry_date <= ?
        GROUP BY l.account_id`,
      [bookBranchIds, to],
    );

    return result.rows;
  }
}
