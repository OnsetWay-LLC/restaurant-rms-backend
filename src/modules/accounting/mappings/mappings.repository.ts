import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';

import type {
  AccountMappingRow,
  MappingResolveRow,
  MappingAccountRow,
  MappingBranchRow,
} from './mappings.types';

const APP_SCHEMA = 'app';
const TABLE_NAME = 'acc_account_mappings';

@Injectable()
export class MappingsRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  async findAll(): Promise<AccountMappingRow[]> {
    const rows = (await this.databaseService
      .getConnection()
      .from(`${APP_SCHEMA}.${TABLE_NAME} as m`)
      .join(`${APP_SCHEMA}.acc_accounts as a`, 'a.id', 'm.account_id')
      .select(
        'm.id',
        'm.mapping_key',
        'm.account_id',
        'm.branch_id',
        'a.code as account_code',
        'a.name as account_name',
        'm.updated_at',
        'm.updated_by',
      )
      .orderBy('m.mapping_key', 'asc')) as AccountMappingRow[];

    return rows;
  }

  /*
   * Branch override first, then the default (FR-ACC-003).
   */
  async resolveAccountId(
    mappingKey: string,
    branchId: string | null,
    trx?: Knex.Transaction,
  ): Promise<string | null> {
    const knex = trx ?? this.databaseService.getConnection();

    const rows = await knex<MappingResolveRow>(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .select('account_id', 'branch_id')
      .where({ mapping_key: mappingKey })
      .where((builder) => {
        builder.whereNull('branch_id');

        if (branchId) {
          builder.orWhere('branch_id', branchId);
        }
      });

    const branchRow = rows.find((row) => row.branch_id !== null);
    const defaultRow = rows.find((row) => row.branch_id === null);

    return branchRow?.account_id ?? defaultRow?.account_id ?? null;
  }

  findAccount(id: string): Promise<MappingAccountRow | undefined> {
    return this.databaseService
      .getConnection()<MappingAccountRow>('acc_accounts')
      .withSchema(APP_SCHEMA)
      .select('id', 'account_type', 'is_active', 'is_postable')
      .where({ id })
      .first();
  }

  findBranch(id: string): Promise<MappingBranchRow | undefined> {
    return this.databaseService
      .getConnection()<MappingBranchRow>('branches')
      .withSchema(APP_SCHEMA)
      .select('id')
      .where({ id })
      .first();
  }

  async upsert(
    mappingKey: string,
    accountId: string,
    branchId: string | null,
    actorUserId: string,
  ): Promise<void> {
    const knex = this.databaseService.getConnection();

    await knex.transaction(async (trx) => {
      const query = trx(TABLE_NAME)
        .withSchema(APP_SCHEMA)
        .where({ mapping_key: mappingKey });

      if (branchId) {
        query.where('branch_id', branchId);
      } else {
        query.whereNull('branch_id');
      }

      const updated = await query.update({
        account_id: accountId,
        updated_at: trx.fn.now(),
        updated_by: actorUserId,
      });

      if (updated === 0) {
        await trx(TABLE_NAME).withSchema(APP_SCHEMA).insert({
          mapping_key: mappingKey,
          account_id: accountId,
          branch_id: branchId,
          updated_by: actorUserId,
        });
      }
    });
  }

  async deleteBranchOverride(
    mappingKey: string,
    branchId: string,
  ): Promise<number> {
    return this.databaseService
      .getConnection()(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({ mapping_key: mappingKey, branch_id: branchId })
      .delete();
  }
}
