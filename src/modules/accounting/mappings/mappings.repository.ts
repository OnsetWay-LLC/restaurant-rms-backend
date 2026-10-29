import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';

import type { AccountMappingRow, MappingAccountRow } from './mappings.types';

const APP_SCHEMA = 'app';
const TABLE_NAME = 'acc_account_mappings';

@Injectable()
export class MappingsRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  get knex(): Knex {
    return this.databaseService.getConnection();
  }

  async findByBook(
    bookBranchId: string,
    trx?: Knex,
  ): Promise<AccountMappingRow[]> {
    const rows = (await (trx ?? this.knex)
      .from(`${APP_SCHEMA}.${TABLE_NAME} as m`)
      .join(`${APP_SCHEMA}.acc_accounts as a`, 'a.id', 'm.account_id')
      .select(
        'm.mapping_key',
        'm.account_id',
        'm.book_branch_id',
        'a.code as account_code',
        'a.name as account_name',
        'm.updated_at',
        'm.updated_by',
      )
      .where('m.book_branch_id', bookBranchId)
      .orderBy('m.mapping_key', 'asc')) as AccountMappingRow[];

    return rows;
  }

  async resolveAccountId(
    mappingKey: string,
    bookBranchId: string,
    trx?: Knex,
  ): Promise<string | null> {
    const row = await (trx ?? this.knex)(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .select<{ account_id: string }[]>('account_id')
      .where({ mapping_key: mappingKey, book_branch_id: bookBranchId })
      .first<{ account_id: string } | undefined>();

    return row?.account_id ?? null;
  }

  findAccount(id: string, trx?: Knex): Promise<MappingAccountRow | undefined> {
    return (trx ?? this.knex)<MappingAccountRow>('acc_accounts')
      .withSchema(APP_SCHEMA)
      .select(
        'id',
        'book_branch_id',
        'code',
        'account_type',
        'level',
        'is_active',
        'is_postable',
      )
      .where({ id })
      .first();
  }

  async upsert(
    trx: Knex,
    bookBranchId: string,
    mappingKey: string,
    accountId: string,
    actorUserId: string,
  ): Promise<void> {
    await trx(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .insert({
        book_branch_id: bookBranchId,
        mapping_key: mappingKey,
        account_id: accountId,
        updated_by: actorUserId,
      })
      .onConflict(['book_branch_id', 'mapping_key'])
      .merge({
        account_id: accountId,
        updated_at: trx.fn.now(),
        updated_by: actorUserId,
      });
  }
}
