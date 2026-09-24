import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../database/database.service';

const APP_SCHEMA = 'app';
const TABLE_NAME = 'sec_mfa_challenges';

export interface MfaChallengeRecord {
  id: string;
  user_id: string;
  channel: string;
  code_hash: string;
  expires_at: Date;
  used_at: Date | null;
  attempt_count: number;
  created_at: Date;
}

export interface CreateMfaChallengeRecord {
  id: string;
  user_id: string;
  channel: 'email';
  code_hash: string;
  expires_at: Date;
}

@Injectable()
export class MfaChallengesRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  private db(trx?: Knex.Transaction): Knex | Knex.Transaction {
    return trx ?? this.databaseService.getConnection();
  }

  async create(
    record: CreateMfaChallengeRecord,
    trx?: Knex.Transaction,
  ): Promise<MfaChallengeRecord> {
    const knex = this.db(trx);

    const [created] = await knex<MfaChallengeRecord>(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .insert(record)
      .returning('*');

    return created;
  }

  findById(
    challengeId: string,
    trx?: Knex.Transaction,
  ): Promise<MfaChallengeRecord | undefined> {
    const knex = this.db(trx);

    return knex<MfaChallengeRecord>(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({
        id: challengeId,
      })
      .first();
  }

  findByIdForUpdate(
    challengeId: string,
    trx: Knex.Transaction,
  ): Promise<MfaChallengeRecord | undefined> {
    return trx<MfaChallengeRecord>(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({
        id: challengeId,
      })
      .forUpdate()
      .first();
  }

  async invalidateUnusedByUser(
    userId: string,
    trx?: Knex.Transaction,
  ): Promise<void> {
    const knex = this.db(trx);

    await knex<MfaChallengeRecord>(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({
        user_id: userId,
      })
      .whereNull('used_at')
      .update({
        used_at: new Date(),
      });
  }

  async incrementAttempts(
    challengeId: string,
    trx: Knex.Transaction,
  ): Promise<void> {
    await trx<MfaChallengeRecord>(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({
        id: challengeId,
      })
      .increment('attempt_count', 1);
  }

  async markUsed(challengeId: string, trx?: Knex.Transaction): Promise<void> {
    const knex = this.db(trx);

    await knex<MfaChallengeRecord>(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({
        id: challengeId,
      })
      .whereNull('used_at')
      .update({
        used_at: new Date(),
      });
  }
}
