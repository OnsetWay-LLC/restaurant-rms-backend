import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../database/database.service';

const APP_SCHEMA = 'app';
const TABLE_NAME = 'sec_password_reset_tokens';

export interface PasswordResetTokenRecord {
  id: string;
  user_id: string;
  token_hash: string;
  expires_at: Date;
  used_at: Date | null;
  created_at: Date;
}

export interface CreatePasswordResetTokenRecord {
  id: string;
  user_id: string;
  token_hash: string;
  expires_at: Date;
}

@Injectable()
export class PasswordResetRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  private db(trx?: Knex.Transaction): Knex | Knex.Transaction {
    return trx ?? this.databaseService.getConnection();
  }

  async create(
    data: CreatePasswordResetTokenRecord,
    trx?: Knex.Transaction,
  ): Promise<void> {
    const knex = this.db(trx);

    await knex<PasswordResetTokenRecord>(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .insert(data);
  }

  async invalidateUnusedByUser(
    userId: string,
    trx?: Knex.Transaction,
  ): Promise<void> {
    const knex = this.db(trx);

    await knex<PasswordResetTokenRecord>(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({
        user_id: userId,
      })
      .whereNull('used_at')
      .update({
        used_at: new Date(),
      });
  }

  findByHash(
    tokenHash: string,
    trx?: Knex.Transaction,
  ): Promise<PasswordResetTokenRecord | undefined> {
    const knex = this.db(trx);

    return knex<PasswordResetTokenRecord>(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({
        token_hash: tokenHash,
      })
      .first();
  }

  findByHashForUpdate(
    tokenHash: string,
    trx: Knex.Transaction,
  ): Promise<PasswordResetTokenRecord | undefined> {
    return trx<PasswordResetTokenRecord>(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({
        token_hash: tokenHash,
      })
      .forUpdate()
      .first();
  }

  async markUsed(id: string, trx?: Knex.Transaction): Promise<void> {
    const knex = this.db(trx);

    await knex<PasswordResetTokenRecord>(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({
        id,
      })
      .whereNull('used_at')
      .update({
        used_at: new Date(),
      });
  }
}
