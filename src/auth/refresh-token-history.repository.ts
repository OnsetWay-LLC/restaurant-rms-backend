import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../database/database.service';

export interface RefreshTokenHistoryRecord {
  id: string;
  session_id: string;
  token_hash: string;
  consumed_at: Date;
  expires_at: Date;
}

export interface CreateRefreshTokenHistoryRecord {
  session_id: string;
  token_hash: string;
  expires_at: Date;
}

@Injectable()
export class RefreshTokenHistoryRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  async createConsumed(
    record: CreateRefreshTokenHistoryRecord,
    trx: Knex.Transaction,
  ): Promise<void> {
    await trx('sec_refresh_token_history').withSchema('app').insert({
      session_id: record.session_id,
      token_hash: record.token_hash,
      expires_at: record.expires_at,
    });
  }

  findBySessionAndTokenHash(
    sessionId: string,
    tokenHash: string,
    trx?: Knex.Transaction,
  ): Promise<RefreshTokenHistoryRecord | undefined> {
    const knex = trx ?? this.databaseService.getConnection();

    return knex<RefreshTokenHistoryRecord>('sec_refresh_token_history')
      .withSchema('app')
      .where({
        session_id: sessionId,
        token_hash: tokenHash,
      })
      .first();
  }
}
