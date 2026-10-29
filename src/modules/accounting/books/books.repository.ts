import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';

import type { AccBook, BookBranchRow } from './books.types';

const APP_SCHEMA = 'app';

@Injectable()
export class BooksRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  get knex(): Knex {
    return this.databaseService.getConnection();
  }

  transaction<T>(handler: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
    return this.knex.transaction(handler);
  }

  /*
   * Serializes the creation of books (two clicks / two postings).
   */
  async lock(trx: Knex.Transaction): Promise<void> {
    await trx.raw("SELECT pg_advisory_xact_lock(hashtext('acc_books'))");
  }

  findBook(branchId: string, trx?: Knex): Promise<AccBook | undefined> {
    return (trx ?? this.knex)<AccBook>('acc_books')
      .withSchema(APP_SCHEMA)
      .where({ branch_id: branchId })
      .first();
  }

  findBooks(trx?: Knex): Promise<AccBook[]> {
    return (trx ?? this.knex)<AccBook>('acc_books').withSchema(APP_SCHEMA);
  }

  findMotherBook(trx?: Knex): Promise<AccBook | undefined> {
    return (trx ?? this.knex)<AccBook>('acc_books')
      .withSchema(APP_SCHEMA)
      .where({ is_mother: true })
      .first();
  }

  async findLinkedBookIds(trx?: Knex): Promise<string[]> {
    const rows = await (trx ?? this.knex)<AccBook>('acc_books')
      .withSchema(APP_SCHEMA)
      .select('branch_id')
      .where({ linked_to_mother: true });

    return rows.map((row) => row.branch_id);
  }

  async findHeadOffice(trx?: Knex): Promise<BookBranchRow | undefined> {
    const row: unknown = await (trx ?? this.knex)('branches')
      .withSchema(APP_SCHEMA)
      .select('id', 'name', 'code', 'is_head_office', 'status')
      .where({ is_head_office: true })
      .orderBy('created_at', 'asc')
      .first();

    return row as BookBranchRow | undefined;
  }

  async findBranch(id: string, trx?: Knex): Promise<BookBranchRow | undefined> {
    const row: unknown = await (trx ?? this.knex)('branches')
      .withSchema(APP_SCHEMA)
      .select('id', 'name', 'code', 'is_head_office', 'status')
      .where({ id })
      .first();

    return row as BookBranchRow | undefined;
  }

  async findBranches(trx?: Knex): Promise<BookBranchRow[]> {
    const rows: unknown = await (trx ?? this.knex)('branches')
      .withSchema(APP_SCHEMA)
      .select('id', 'name', 'code', 'is_head_office', 'status')
      .whereNull('archived_at')
      .orderBy([
        { column: 'is_head_office', order: 'desc' },
        { column: 'name', order: 'asc' },
      ]);

    return rows as BookBranchRow[];
  }

  async insertBook(trx: Knex, book: Partial<AccBook>): Promise<AccBook> {
    const [row] = await trx('acc_books')
      .withSchema(APP_SCHEMA)
      .insert({
        ...book,
        root_codes: book.root_codes ? JSON.stringify(book.root_codes) : null,
      })
      .returning<AccBook[]>('*');

    if (!row) throw new Error('Failed to create the book.');

    return row;
  }

  async updateBook(branchId: string, changes: Partial<AccBook>): Promise<void> {
    await this.knex('acc_books')
      .withSchema(APP_SCHEMA)
      .where({ branch_id: branchId })
      .update(changes);
  }

  async countAccounts(): Promise<Map<string, number>> {
    const rows = await this.knex('acc_accounts')
      .withSchema(APP_SCHEMA)
      .select('book_branch_id')
      .count<{ book_branch_id: string; count: string }[]>('* as count')
      .groupBy('book_branch_id');

    return new Map(rows.map((row) => [row.book_branch_id, Number(row.count)]));
  }

  async mappedKeys(trx?: Knex): Promise<Map<string, string[]>> {
    const rows = await (trx ?? this.knex)('acc_account_mappings')
      .withSchema(APP_SCHEMA)
      .select<{ book_branch_id: string; mapping_key: string }[]>(
        'book_branch_id',
        'mapping_key',
      );
    const map = new Map<string, string[]>();

    for (const row of rows) {
      map.set(row.book_branch_id, [
        ...(map.get(row.book_branch_id) ?? []),
        row.mapping_key,
      ]);
    }

    return map;
  }

  async hasJournalEntries(branchId: string, trx?: Knex): Promise<boolean> {
    const row: unknown = await (trx ?? this.knex)('acc_journal_entries')
      .withSchema(APP_SCHEMA)
      .select('id')
      .where({ book_branch_id: branchId })
      .first();

    return row !== undefined;
  }

  /*
   * The mother's mappings as (key → account code), for a linked copy.
   */
  mappingCodes(
    bookBranchId: string,
    trx?: Knex,
  ): Promise<{ mapping_key: string; code: string }[]> {
    return (trx ?? this.knex)(`${APP_SCHEMA}.acc_account_mappings as m`)
      .join(`${APP_SCHEMA}.acc_accounts as a`, 'a.id', 'm.account_id')
      .select<{ mapping_key: string; code: string }[]>(
        'm.mapping_key',
        'a.code',
      )
      .where('m.book_branch_id', bookBranchId);
  }
}
