import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';

import type {
  Account,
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

  transaction<T>(handler: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
    return this.databaseService.getConnection().transaction(handler);
  }

  findAll(filters: AccountListFilters): Promise<Account[]> {
    const query = this.databaseService
      .getConnection()<Account>(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .select('*');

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

    return query.orderBy('code', 'asc');
  }

  findById(id: string, trx?: Knex.Transaction): Promise<Account | undefined> {
    const knex = trx ?? this.databaseService.getConnection();

    return knex<Account>(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({ id })
      .first();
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
    code: string,
    trx?: Knex.Transaction,
  ): Promise<Account | undefined> {
    const knex = trx ?? this.databaseService.getConnection();

    return knex<Account>(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({ code })
      .first();
  }

  findChildCodes(
    parentId: string,
    trx?: Knex.Transaction,
  ): Promise<AccountCodeRow[]> {
    const knex = trx ?? this.databaseService.getConnection();

    return knex<Account>(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .select<AccountCodeRow[]>('id', 'code')
      .where({ parent_account_id: parentId });
  }

  async countAll(trx?: Knex.Transaction): Promise<number> {
    const knex = trx ?? this.databaseService.getConnection();

    const rows = await knex(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .count<AccountCountRow[]>('* as count');

    return Number(rows[0]?.count ?? 0);
  }

  /*
   * Serializes chart initialization (two owners clicking at once).
   */
  async lockChart(trx: Knex.Transaction): Promise<void> {
    await trx.raw("SELECT pg_advisory_xact_lock(hashtext('acc_chart_init'))");
  }

  async findMappedKeys(): Promise<string[]> {
    const rows = await this.databaseService
      .getConnection()<{ mapping_key: string }>('acc_account_mappings')
      .withSchema(APP_SCHEMA)
      .distinct('mapping_key')
      .whereNull('branch_id');

    return rows.map((row) => row.mapping_key);
  }

  async insertMapping(
    trx: Knex.Transaction,
    mappingKey: string,
    accountId: string,
    actorUserId: string,
  ): Promise<void> {
    await trx('acc_account_mappings').withSchema(APP_SCHEMA).insert({
      mapping_key: mappingKey,
      account_id: accountId,
      branch_id: null,
      updated_by: actorUserId,
    });
  }

  async countActiveChildren(parentId: string): Promise<number> {
    const rows = await this.databaseService
      .getConnection()(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({ parent_account_id: parentId, is_active: true })
      .count<AccountCountRow[]>('* as count');

    return Number(rows[0]?.count ?? 0);
  }

  async countJournalLines(
    accountId: string,
    trx?: Knex.Transaction,
  ): Promise<number> {
    const knex = trx ?? this.databaseService.getConnection();

    const rows = await knex('acc_journal_lines')
      .withSchema(APP_SCHEMA)
      .where({ account_id: accountId })
      .count<AccountCountRow[]>('* as count');

    return Number(rows[0]?.count ?? 0);
  }

  async countMappings(accountId: string): Promise<number> {
    const rows = await this.databaseService
      .getConnection()('acc_account_mappings')
      .withSchema(APP_SCHEMA)
      .where({ account_id: accountId })
      .count<AccountCountRow[]>('* as count');

    return Number(rows[0]?.count ?? 0);
  }

  async insert(
    trx: Knex.Transaction,
    data: CreateAccountRecord,
  ): Promise<Account> {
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
   * A parent with children is a header account (not postable).
   */
  async markNotPostable(
    trx: Knex.Transaction,
    id: string,
    actorUserId: string,
  ): Promise<void> {
    await trx(TABLE_NAME).withSchema(APP_SCHEMA).where({ id }).update({
      is_postable: false,
      updated_at: trx.fn.now(),
      updated_by: actorUserId,
    });
  }

  async update(
    id: string,
    data: UpdateAccountRecord,
    actorUserId: string,
  ): Promise<Account | undefined> {
    const knex = this.databaseService.getConnection();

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
}
