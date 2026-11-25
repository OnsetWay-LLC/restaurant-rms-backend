import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';

import { pgUuidArray } from '../n7/n7.common';

import type { PostingRule } from './posting-rules.types';

const APP = 'app';

@Injectable()
export class PostingRulesRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  connection(): Knex {
    return this.databaseService.getConnection();
  }

  transaction<T>(handler: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
    return this.connection().transaction(handler);
  }

  async list(filters: {
    book_ids: string[];
    book_branch_id?: string;
    event_key?: string;
    active?: boolean;
  }): Promise<PostingRule[]> {
    const where: string[] = [
      '(r.book_branch_id IS NULL OR r.book_branch_id = ANY(?::uuid[]))',
    ];
    const params: Knex.RawBinding[] = [pgUuidArray(filters.book_ids)];

    if (filters.book_branch_id) {
      where.push('(r.book_branch_id IS NULL OR r.book_branch_id = ?)');
      params.push(filters.book_branch_id);
    }

    if (filters.event_key) {
      where.push('r.event_key = ?');
      params.push(filters.event_key);
    }

    if (filters.active !== undefined) {
      where.push('r.is_active = ?');
      params.push(filters.active);
    }

    const result: { rows: PostingRule[] } = await this.connection().raw(
      `SELECT r.* FROM ${APP}.acc_posting_rules r
        WHERE ${where.join(' AND ')}
        ORDER BY r.event_key, r.is_active DESC, r.activated_at DESC NULLS LAST, r.created_at DESC`,
      params,
    );

    return result.rows;
  }

  async find(
    id: string,
    trx?: Knex,
    lock = false,
  ): Promise<PostingRule | undefined> {
    const query = (trx ?? this.connection())('acc_posting_rules')
      .withSchema(APP)
      .where({ id });

    if (lock) {
      void query.forUpdate();
    }

    return await query.first<PostingRule | undefined>();
  }

  async insert(data: Record<string, unknown>): Promise<PostingRule> {
    const [row] = await this.connection()('acc_posting_rules')
      .withSchema(APP)
      .insert(data)
      .returning<PostingRule[]>('*');

    if (!row) {
      throw new Error('Failed to create the rule.');
    }

    return row;
  }

  async update(
    trx: Knex.Transaction,
    id: string,
    data: Record<string, unknown>,
  ): Promise<PostingRule> {
    const [row] = await trx('acc_posting_rules')
      .withSchema(APP)
      .where({ id })
      .update(data)
      .returning<PostingRule[]>('*');

    if (!row) {
      throw new Error('Failed to update the rule.');
    }

    return row;
  }

  /* active rules of an event that apply to a book (own book + all-books) */
  async activeFor(
    trx: Knex,
    eventKey: string,
    bookBranchId: string,
  ): Promise<PostingRule[]> {
    const result: { rows: PostingRule[] } = await trx.raw(
      `SELECT * FROM ${APP}.acc_posting_rules
        WHERE event_key = ? AND is_active = true
          AND (book_branch_id IS NULL OR book_branch_id = ?)`,
      [eventKey, bookBranchId],
    );

    return result.rows;
  }

  /* active rules in the same scope as `rule` (same event and same book) */
  async activePeers(
    trx: Knex.Transaction,
    rule: PostingRule,
  ): Promise<PostingRule[]> {
    const result: { rows: PostingRule[] } = await trx.raw(
      `SELECT * FROM ${APP}.acc_posting_rules
        WHERE event_key = ? AND is_active = true AND id <> ?
          AND book_branch_id IS NOT DISTINCT FROM ?::uuid
        FOR UPDATE`,
      [rule.event_key, rule.id, rule.book_branch_id],
    );

    return result.rows;
  }

  async accountsInBook(ids: string[]): Promise<
    Array<{
      id: string;
      book_branch_id: string;
      is_active: boolean;
      is_postable: boolean;
    }>
  > {
    return await this.connection()('acc_accounts')
      .withSchema(APP)
      .select<
        Array<{
          id: string;
          book_branch_id: string;
          is_active: boolean;
          is_postable: boolean;
        }>
      >('id', 'book_branch_id', 'is_active', 'is_postable')
      .whereIn('id', ids);
  }
}
