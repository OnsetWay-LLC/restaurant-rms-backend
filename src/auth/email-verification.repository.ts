import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../database/database.service';

const APP_SCHEMA = 'app';
const TABLE_NAME = 'sec_email_verification_tokens';

export interface EmailVerificationTokenRecord {
  id: string;
  user_id: string;
  email: string;
  token_hash: string;
  expires_at: Date;
  used_at: Date | null;
  created_at: Date;
}

export interface CreateEmailVerificationTokenRecord {
  id: string;
  user_id: string;
  email: string;
  token_hash: string;
  expires_at: Date;
}

@Injectable()
export class EmailVerificationRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  private db(trx?: Knex.Transaction): Knex | Knex.Transaction {
    return trx ?? this.databaseService.getConnection();
  }

  async create(
    data: CreateEmailVerificationTokenRecord,
    trx?: Knex.Transaction,
  ): Promise<void> {
    await this.db(trx)<EmailVerificationTokenRecord>(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .insert(data);
  }

  async invalidateUnusedByUser(
    userId: string,
    trx?: Knex.Transaction,
  ): Promise<void> {
    await this.db(trx)<EmailVerificationTokenRecord>(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({ user_id: userId })
      .whereNull('used_at')
      .update({ used_at: new Date() });
  }

  findByHashForUpdate(
    tokenHash: string,
    trx: Knex.Transaction,
  ): Promise<EmailVerificationTokenRecord | undefined> {
    return trx<EmailVerificationTokenRecord>(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({ token_hash: tokenHash })
      .forUpdate()
      .first();
  }

  async markUsed(id: string, trx?: Knex.Transaction): Promise<void> {
    await this.db(trx)<EmailVerificationTokenRecord>(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({ id })
      .whereNull('used_at')
      .update({ used_at: new Date() });
  }

  async markUserEmailVerified(
    userId: string,
    trx: Knex.Transaction,
  ): Promise<void> {
    const now = new Date();

    await trx('sec_users')
      .withSchema(APP_SCHEMA)
      .where({ id: userId })
      .update({ email_verified_at: now, updated_at: now });
  }
}
